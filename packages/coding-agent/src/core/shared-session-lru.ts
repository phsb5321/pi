/**
 * Idle-session eviction for a SharedSessionHost: an idle session costs a small record, not a
 * transcript.
 *
 * Problem: the host keeps every registered client's AgentSession alive. A session holds its whole
 * transcript, the projected messages and the agent state, so 200 idle panes with 1 MB transcripts
 * keep hundreds of MiB in the host although nobody looks at them.
 *
 * Example: pane 137 was used an hour ago. It stays attached and shows its last screen, but its
 * session only needs to exist again when the pane sends input.
 *
 * Solution: `SessionLru.open(file)` is the `open` callback of a host registration. It hands the
 * host a stand-in session that starts cold (only the file header is read). Input loads the real
 * session through the caller's `load`; `evictIdle()` and the `maxLive` bound dispose idle sessions
 * and keep a record: id, cwd, leaf, entry count and the last screen text. The transcript stays on
 * disk, so reload is `SessionManager.open` of the same file.
 *
 * Nothing is lost: a session is evicted only when it is idle, not in a prompt, its leaf is the
 * last entry and that entry is the last line of its file (Pi writes nothing to disk before the
 * first assistant message). What a session holds only in memory keeps it loaded: the session names its own
 * (`unrecordedState`), the host its own (`context.heldBy`), and `objection` asks the extensions.
 *
 * Cold reads (PORT-HARDEN F6): a cold stand-in answers the leaf id and the entry count from its eviction
 * record while the file is unchanged, and otherwise from the file's index (`session-index.ts`: a sidecar
 * beside the transcript, never a full parse per attach). Entries are parsed only when a replay asks for them.
 *
 * Reload custody (PORT-HARDEN F7): the file's size and mtime are recorded at eviction. A reload of a file
 * that changed since then is refused: another process may hold it, and loading it would be a second writer.
 *
 * ponytail: the stand-in implements the AgentSession members SharedSessionHost uses
 * (sessionId, sessionManager.getSessionId/getCwd/getEntries/getEntryCount/releaseEntryIndex, subscribe,
 * prompt, waitForIdle, isIdle, isStreaming, isCompacting, dispose, messages, getCommands, prepareCommand,
 * setSessionName, getAvailableThinkingLevels, setThinkingLevel, reload, compact, abort), and is cast to
 * AgentSession. It must not have an `extensionRunner`: the host would then shut the extensions down twice. A structural `SharedHostedSession` type for
 * `register.open` in shared-session-host.ts removes the cast; that change is requested from the
 * host owner. Entry reads of a cold session load the file transiently.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentSession, AgentSessionEvent, AgentSessionEventListener } from "./agent-session.ts";
import { SessionIndex } from "./session-index.ts";
import { type SessionEntry, type SessionHeader, separateReusedIds } from "./session-manager.ts";
import {
	adoptOwnerCheck,
	disposeSharedSession,
	type SharedClientContext,
	type SharedHostedSession,
} from "./shared-session-host.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";

export interface SessionLruLoad {
	/** A session whose SessionManager was opened on the given file. */
	readonly session: AgentSession;
	/** Frees what `load` created besides the session. Called after `session.dispose()`. */
	release?(): void | Promise<void>;
}

export type SessionLruLoader = (sessionFile: string, context: SharedClientContext) => Promise<SessionLruLoad>;

export interface SessionLruOptions {
	/** Most sessions kept loaded at once; the least recently used idle one is evicted first. */
	readonly maxLive: number;
	/** Create the session for `sessionFile`. Called on first use and after every eviction. `open` needs it. */
	load?(sessionFile: string, context: SharedClientContext): Promise<SessionLruLoad>;
	/** Most loads at the same time; the others wait for their turn. Default: no limit. */
	readonly maxLoading?: number;
	/** What an eviction would lose that neither the session nor the host can see, or undefined. Asked before each one. */
	objection?(session: AgentSession): Promise<string | undefined>;
	/** Characters of the last assistant text kept as the idle screen. Default 2000. */
	readonly screenChars?: number;
}

export interface SessionLruRecord {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly cwd: string;
	readonly live: boolean;
	/** Last entry id at eviction; undefined before the first load. */
	readonly leafId: string | undefined;
	readonly entryCount: number | undefined;
	readonly lastScreen: string;
	readonly lastUsed: number;
	/** Why the last eviction left the session loaded. */
	readonly heldBy: string | undefined;
}

const TAIL_BYTES = 64 * 1024;
/** How much of its transcript an evicted session reads for a pane that attaches to it. */
const SCREEN_BYTES = 256 * 1024;

/** The header line of a session file, without reading the transcript. */
export function readSessionHeader(file: string): SessionHeader {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(TAIL_BYTES);
		const length = readSync(fd, buffer, 0, buffer.length, 0);
		const line = buffer.subarray(0, length).toString("utf8").split("\n", 1)[0];
		const header = JSON.parse(line) as SessionHeader;
		if (header.type !== "session" || !header.id) throw new Error(`Not a session file: ${file}`);
		return header;
	} finally {
		closeSync(fd);
	}
}

/** The whole lines in the last `bytes` of the file, and at least the last line, however long it is. */
function tailLines(file: string, bytes: number): string[] {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		for (let window = bytes; ; window *= 4) {
			const start = Math.max(0, size - window);
			const buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
			const lines = buffer.toString("utf8").split("\n");
			// The window cuts its first line, unless it holds the whole file.
			if (start > 0) lines.shift();
			const whole = lines.filter((line) => line.trim());
			if (whole.length > 0 || start === 0) return whole;
		}
	} finally {
		closeSync(fd);
	}
}

/** Id of the last entry line in the file, or undefined when only the header is there. */
function lastFileEntryId(file: string): string | undefined {
	try {
		const last = tailLines(file, TAIL_BYTES).at(-1);
		if (!last) return undefined;
		const entry = JSON.parse(last) as { type?: string; id?: string };
		return entry.type === "session" ? undefined : entry.id;
	} catch {
		// No file or a partial write: treat as not on disk.
		return undefined;
	}
}

/** The messages at the end of the transcript, along the branch of its last entry. */
function recentMessages(file: string): AgentMessage[] {
	const entries: SessionEntry[] = [];
	for (const line of tailLines(file, SCREEN_BYTES)) {
		try {
			const parsed = JSON.parse(line) as SessionEntry | SessionHeader;
			if (parsed.type !== "session") entries.push(parsed);
		} catch {
			// A damaged line: the session loader skips it too.
		}
	}
	// As the session loader does: else an id that stands twice can lead in a circle, and this runs in the host of all panes.
	separateReusedIds(entries);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const messages: AgentMessage[] = [];
	for (let entry = entries.at(-1); entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined)
		if (entry.type === "message") messages.push(entry.message);
	return messages.reverse();
}

/** Size and modification time: what tells one version of a file from another between two looks. */
interface FileState {
	readonly size: number;
	readonly mtimeMs: number;
}

function fileState(file: string): FileState {
	const stat = statSync(file);
	return { size: stat.size, mtimeMs: stat.mtimeMs };
}

function sameFile(a: FileState, b: FileState): boolean {
	return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function lastAssistantText(session: AgentSession, chars: number): string {
	const message = session.messages.findLast((m) => m.role === "assistant");
	if (!message || !("content" in message) || !Array.isArray(message.content)) return "";
	const text = message.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
	return text.slice(-chars);
}

interface Live {
	readonly session: AgentSession;
	readonly release?: () => void | Promise<void>;
	readonly unsubscribe: () => void;
}

class LruSession {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly cwd: string;
	readonly sessionManager: {
		getSessionId(): string;
		getCwd(): string;
		getEntries(): SessionEntry[];
		getEntryCount(): number;
		releaseEntryIndex(): void;
	};
	private readonly listeners = new Set<AgentSessionEventListener>();
	private live: Live | undefined;
	private loading: Promise<Live> | undefined;
	private readonly prompts = new Set<Promise<void>>();
	private disposal: Promise<void> | undefined;
	private eviction: Promise<void> | undefined;
	private busy = 0;
	private closed = false;
	private index: SessionIndex | undefined;
	private indexKey = "";
	private evictedFile: FileState | undefined;
	leafId: string | undefined;
	entryCount: number | undefined;
	lastScreen = "";
	lastUsed = Date.now();
	heldBy: string | undefined;
	/** The session's commands at the last eviction, so a pane can still list them. */
	private commands: SlashCommandInfo[] = [];
	/** A load was started before: the next one must not see the providers of the old extensions. */
	private loadedBefore: boolean;
	private readonly pool: SessionLru;
	private readonly context: SharedClientContext;
	private readonly load: SessionLruLoader;

	constructor(
		pool: SessionLru,
		sessionFile: string,
		context: SharedClientContext,
		load: SessionLruLoader,
		loaded?: SessionLruLoad,
	) {
		this.pool = pool;
		this.context = context;
		this.load = load;
		this.loadedBefore = loaded !== undefined;
		const manager = loaded?.session.sessionManager;
		// A new session has no file before its first answer; the loaded session knows its id and cwd.
		const header = manager ? { id: manager.getSessionId(), cwd: manager.getCwd() } : readSessionHeader(sessionFile);
		this.sessionId = header.id;
		this.sessionFile = sessionFile;
		this.cwd = header.cwd;
		this.sessionManager = {
			getSessionId: () => this.sessionId,
			getCwd: () => this.cwd,
			getEntries: () => (this.live ? this.live.session.sessionManager.getEntries() : this.coldEntries()),
			getEntryCount: () => this.getEntryCount(),
			releaseEntryIndex: () => this.live?.session.sessionManager.releaseEntryIndex?.(),
		};
		if (loaded) this.front(loaded);
	}

	/** Put a loaded session behind this stand-in. */
	private front({ session, release }: SessionLruLoad): Live {
		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			// Work an extension starts counts as use too.
			this.lastUsed = Date.now();
			for (const listener of this.listeners) listener(event);
		});
		const live = { session, release, unsubscribe };
		this.live = live;
		this.heldBy = undefined;
		adoptOwnerCheck(this as unknown as SharedHostedSession, session);
		this.index?.close();
		this.index = undefined;
		return live;
	}

	/**
	 * Run in this client's provider scope. An eviction can start from another client's load, and input that
	 * waited for an eviction still carries the scope that the eviction retired.
	 */
	private inSeat<T>(action: () => T): T {
		return this.context.run ? this.context.run(action) : action();
	}

	get isIdle(): boolean {
		return this.live?.session.isIdle ?? true;
	}

	get isStreaming(): boolean {
		return this.live?.session.isStreaming ?? false;
	}

	get isCompacting(): boolean {
		return this.live?.session.isCompacting ?? false;
	}

	get isLive(): boolean {
		return this.live !== undefined;
	}

	/** PORT-HARDEN F6: while cold, entries change only through an attachment's prompt; the host reads none at attach. */
	get appendsOnlyOnPrompt(): boolean {
		return this.live === undefined;
	}

	/** Id of the latest entry: the live entries, else the eviction record or the file's index. */
	getEntryTail(): string | undefined {
		return this.live ? this.live.session.sessionManager.getEntries().at(-1)?.id : (this.coldLeafId() ?? undefined);
	}

	getEntryCount(): number {
		if (!this.live) return this.coldEntryCount();
		const manager = this.live.session.sessionManager;
		return manager.getEntryCount?.() ?? manager.getEntries().length;
	}

	/** True when the file changed since the last eviction: another process may hold it (F7). */
	private fileChangedSinceEviction(): boolean {
		const evicted = this.evictedFile;
		return evicted !== undefined && !sameFile(evicted, fileState(this.sessionFile));
	}

	/** The file's index, opened again when the file changed since the last open. */
	private coldIndex(): SessionIndex {
		const state = fileState(this.sessionFile);
		const key = `${state.size}:${state.mtimeMs}`;
		if (!this.index || this.indexKey !== key) {
			this.index?.close();
			this.index = SessionIndex.open(this.sessionFile);
			this.indexKey = key;
		}
		return this.index;
	}

	/** The record of an unchanged file answers without opening it; else one sidecar read replaces a full parse. */
	private coldLeafId(): string | null {
		if (this.leafId === undefined || this.fileChangedSinceEviction()) return this.coldIndex().leafId;
		return this.leafId;
	}

	private coldEntryCount(): number {
		if (this.entryCount === undefined || this.fileChangedSinceEviction()) return this.coldIndex().size;
		return this.entryCount;
	}

	private coldEntries(): SessionEntry[] {
		const index = this.coldIndex();
		return index.isSession ? index.readAll() : [];
	}

	subscribe(listener: AgentSessionEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * PORT-HARDEN F8: the members a host command uses.
	 *
	 * Cold semantics are explicit, because a stand-in must stay cold to keep the live bound:
	 * - `messages` and `getCommands()` are reads and load nothing. A cold stand-in answers with the end of the
	 *   transcript, so a pane that attaches sees the chat, and with the commands the session had at its last
	 *   eviction. Before the first load a pane lists the host's own commands only.
	 * - `prepareCommand()` pins the session and loads it, and returns the release. The host holds the pin
	 *   across prepare and execute, so an eviction queued behind the same load cannot take the session a
	 *   command is about to mutate. The caller releases it in a `finally`.
	 * - the mutating members and the levels a mutation validates against require a loaded session and say
	 *   so when they are called cold.
	 * - `abort()` loads only when something can be running.
	 */
	get messages(): AgentMessage[] {
		if (this.live) return this.live.session.messages;
		return recentMessages(this.sessionFile);
	}

	getCommands(): SlashCommandInfo[] {
		return this.live ? this.live.session.getCommands() : this.commands;
	}

	/**
	 * Pin the session and load it for a command; the caller releases the pin when the command ends.
	 *
	 * The pin is taken before the load, as `prompt` does: an eviction queued behind the same load would
	 * otherwise take the session between prepare and the mutation. `evict()` refuses while `busy` is above
	 * zero, so the pin is the existing seam, not a new one.
	 */
	async prepareCommand(): Promise<() => void> {
		this.busy++;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			this.busy--;
			this.lastUsed = Date.now();
		};
		try {
			await this.ensureLive();
		} catch (error) {
			release();
			throw error;
		}
		return release;
	}

	setSessionName(name: string): void {
		const { session } = this.requireLive("setSessionName");
		this.inSeat(() => session.setSessionName(name));
	}

	getAvailableThinkingLevels(): ThinkingLevel[] {
		return this.requireLive("getAvailableThinkingLevels").session.getAvailableThinkingLevels();
	}

	setThinkingLevel(level: ThinkingLevel, options?: Parameters<AgentSession["setThinkingLevel"]>[1]): void {
		const { session } = this.requireLive("setThinkingLevel");
		this.inSeat(() => session.setThinkingLevel(level, options));
	}

	/**
	 * The session's own `/reload`, for a host command. It needs a loaded session like every other
	 * mutation: the host's `command()` calls `prepareCommand()` first, so the pin is already held.
	 */
	async reload(options?: Parameters<AgentSession["reload"]>[0]): Promise<void> {
		const { session } = this.requireLive("reload");
		await this.inSeat(() => session.reload(options));
	}

	/** The session's own compaction, for the host's `/compact` command. Same pin as every mutation. */
	async compact(customInstructions?: string): Promise<Awaited<ReturnType<AgentSession["compact"]>>> {
		const { session } = this.requireLive("compact");
		return await this.inSeat(() => session.compact(customInstructions));
	}

	async abort(): Promise<void> {
		// A cold stand-in cannot have a running turn: eviction needs an idle session, and a prompt in
		// flight keeps `busy` above zero or a load pending. Loading a session to abort nothing would
		// break the live bound.
		if (!this.live && this.busy === 0 && !this.loading) return;
		const live = await this.ensureLive();
		await this.inSeat(() => live.session.abort());
	}

	/** The loaded session, or a named error: a mutation on a cold stand-in is never silently dropped. */
	private requireLive(what: string): Live {
		if (!this.live) throw new Error(`Session ${this.sessionId} is cold: prepareCommand() loads it before ${what}`);
		return this.live;
	}

	prompt(text: string): Promise<void> {
		this.busy++;
		const running = this.ensureLive()
			.then(async (live) => {
				if (this.closed) throw new Error(`Session ${this.sessionId} is closed`);
				await this.inSeat(() => live.session.prompt(text));
			})
			.finally(() => {
				this.prompts.delete(running);
				this.busy--;
				this.lastUsed = Date.now();
			});
		this.prompts.add(running);
		return running;
	}

	async waitForIdle(): Promise<void> {
		// A cold prompt is already admitted even before a live AgentSession exists.
		await Promise.allSettled([...this.prompts, this.loading]);
		await this.eviction;
		await this.live?.session.waitForIdle();
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.closed = true;
		this.disposal = this.disposeNow();
		return this.disposal;
	}

	private async disposeNow(): Promise<void> {
		await this.waitForIdle();
		this.index?.close();
		this.index = undefined;
		const live = this.live;
		this.live = undefined;
		if (live) {
			live.unsubscribe();
			await this.inSeat(() => disposeSharedSession(live.session));
			await live.release?.();
		}
		// Do not release the local reservation before resource cleanup succeeds.
		this.pool.forget(this);
	}

	async ensureLive(): Promise<Live> {
		if (this.closed) throw new Error(`Session ${this.sessionId} is closed`);
		if (this.eviction) await this.eviction;
		if (this.closed) throw new Error(`Session ${this.sessionId} is closed`);
		this.lastUsed = Date.now();
		this.pool.touched(this);
		if (this.live) return this.live;
		this.loading ??= this.loadLive().finally(() => {
			this.loading = undefined;
		});
		return this.loading;
	}

	private async loadLive(): Promise<Live> {
		const loaded = await this.pool.loadInTurn(async () => {
			if (this.closed) throw new Error(`Session ${this.sessionId} is closed`);
			// PORT-HARDEN F7: custody was checked once, at registration. After an eviction another process may
			// have taken the file (the stub path resumes `--session <file>` through the old launcher), and loading
			// it would be a second writer: a file that changed since the eviction is refused, not loaded.
			if (this.fileChangedSinceEviction())
				throw new Error(
					`Session ${this.sessionId} changed on disk since it was evicted; ${this.sessionFile} may have another writer`,
				);
			// Also after a load that failed half way: it may have registered providers.
			if (this.loadedBefore) this.context.renewProviders?.();
			this.loadedBefore = true;
			return await this.inSeat(() => this.load(this.sessionFile, this.context));
		});
		const { session, release } = loaded;
		if (this.closed) {
			// Disposal owns this late resource and is waiting for loading to settle.
			this.live = { session, release, unsubscribe: () => {} };
			throw new Error(`Session ${this.sessionId} is closed`);
		}
		if (session.sessionManager.getSessionId() !== this.sessionId) {
			await this.inSeat(() => disposeSharedSession(session));
			await release?.();
			throw new Error(`Loaded session ${session.sessionManager.getSessionId()} is not ${this.sessionId}`);
		}
		const live = this.front(loaded);
		await this.pool.enforceBound(this);
		if (this.closed) throw new Error(`Session ${this.sessionId} is closed`);
		return live;
	}

	/** What the session, the host or the transcript still needs the live session for, or undefined. */
	private holdReason(live: Live): string | undefined {
		if (this.closed) return "the session is closed";
		if (this.busy > 0 || this.loading) return "input is being handled";
		const held = this.context.heldBy?.() ?? live.session.unrecordedState;
		if (held !== undefined) return held;
		const manager = live.session.sessionManager;
		const last = manager.getEntries().at(-1)?.id;
		if (!existsSync(this.sessionFile) || lastFileEntryId(this.sessionFile) !== last)
			return "the transcript is not on disk yet";
		if (manager.getLeafId() !== (last ?? null)) return "the session is on an earlier branch";
		return undefined;
	}

	/** Where the transcript ends: the next load refuses a file that somebody else changed after this. */
	private recordFile(session: AgentSession): void {
		const entries = session.sessionManager.getEntries();
		this.leafId = entries.at(-1)?.id;
		this.entryCount = entries.length;
		this.evictedFile = fileState(this.sessionFile);
	}

	/** Dispose the live session if it was not used for `idleMs` and nothing can be lost. Returns whether it was evicted. */
	async evict(idleMs = 0): Promise<boolean> {
		const live = this.live;
		const used = () => Date.now() - this.lastUsed < idleMs;
		if (!live || this.eviction || used()) return false;
		let held = this.holdReason(live);
		const { objection } = this.pool.options;
		if (held === undefined && objection) {
			try {
				held = await this.inSeat(() => objection(live.session));
			} catch (error) {
				held = `the unload check failed: ${error instanceof Error ? error.message : String(error)}`;
			}
			// The question took time: input, an event or another eviction may have come first.
			if (this.live !== live || this.eviction || used()) return false;
			held ??= this.holdReason(live);
		}
		this.heldBy = held;
		if (held !== undefined) return false;
		this.lastScreen = lastAssistantText(live.session, this.pool.screenChars);
		this.commands = live.session.getCommands();
		this.recordFile(live.session);
		this.live = undefined;
		// Keep the reservation through teardown, even if a load or close races it.
		// A rejected release stays latched: the old resource is not known stopped.
		const eviction = Promise.resolve().then(async () => {
			live.unsubscribe();
			await this.inSeat(() => disposeSharedSession(live.session, "reload"));
			// A shutdown handler may have saved its state in the transcript.
			this.recordFile(live.session);
			await live.release?.();
			this.context.renewProviders?.();
		});
		this.eviction = eviction;
		await eviction;
		this.eviction = undefined;
		return true;
	}
}

export class SessionLru {
	readonly options: SessionLruOptions;
	readonly screenChars: number;
	private readonly sessions = new Map<string, LruSession>();
	private trimming: Promise<void> = Promise.resolve();
	private loading = 0;
	private readonly loadQueue: Array<() => void> = [];

	constructor(options: SessionLruOptions) {
		if (!(options.maxLive >= 1)) throw new Error("SessionLru needs maxLive >= 1");
		this.options = options;
		this.screenChars = options.screenChars ?? 2000;
	}

	/** The `open` callback for `SharedSessionHost.register`: a cold session on `sessionFile`. */
	open(
		sessionFile: string,
		load: SessionLruLoader | undefined = this.options.load?.bind(this.options),
	): (context: SharedClientContext) => Promise<SharedHostedSession> {
		return async (context) => {
			if (!load) throw new Error("SessionLru.open needs a load function");
			const session = new LruSession(this, sessionFile, context, load);
			if (this.sessions.has(session.sessionId)) throw new Error(`Session ${session.sessionId} is already open`);
			this.sessions.set(session.sessionId, session);
			return session as unknown as SharedHostedSession;
		};
	}

	/**
	 * Like `open`, but the session is loaded now and later again by its own `load`. A session file that does not
	 * exist yet, a refused load and the extensions' start then behave as they do without eviction.
	 */
	openLoaded(
		sessionFile: string,
		load: SessionLruLoader,
	): (context: SharedClientContext) => Promise<SharedHostedSession> {
		return async (context) => {
			const loaded = await this.loadInTurn(() => load(sessionFile, context));
			const session = new LruSession(this, sessionFile, context, load, loaded);
			// Two files can carry one session id. The host refuses the second, which must not replace the first here.
			if (!this.sessions.has(session.sessionId)) this.sessions.set(session.sessionId, session);
			await this.enforceBound(session);
			return session as unknown as SharedHostedSession;
		};
	}

	get liveCount(): number {
		let count = 0;
		for (const session of this.sessions.values()) if (session.isLive) count++;
		return count;
	}

	record(sessionId: string): SessionLruRecord | undefined {
		const s = this.sessions.get(sessionId);
		if (!s) return undefined;
		return {
			sessionId: s.sessionId,
			sessionFile: s.sessionFile,
			cwd: s.cwd,
			live: s.isLive,
			leafId: s.leafId,
			entryCount: s.entryCount,
			lastScreen: s.lastScreen,
			lastUsed: s.lastUsed,
			heldBy: s.isLive ? s.heldBy : undefined,
		};
	}

	/** Load a session without input, for example when its pane gains focus. */
	async load(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`Unknown session ${sessionId}`);
		await session.ensureLive();
	}

	/** Evict every live session that was not used for `idleMs` and has nothing to lose. Returns how many were evicted. */
	async evictIdle(idleMs = 0): Promise<number> {
		let evicted = 0;
		for (const session of [...this.sessions.values()]) if (await session.evict(idleMs)) evicted++;
		return evicted;
	}

	/** @internal Keep insertion order as recency order. */
	touched(session: LruSession): void {
		this.sessions.delete(session.sessionId);
		this.sessions.set(session.sessionId, session);
	}

	/** @internal */
	forget(session: LruSession): void {
		if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
	}

	/** @internal Run a load now, or when one of the `maxLoading` loads before it has ended. */
	async loadInTurn<T>(load: () => Promise<T>): Promise<T> {
		if (this.loading < (this.options.maxLoading ?? Number.POSITIVE_INFINITY)) this.loading++;
		else await new Promise<void>((resolve) => this.loadQueue.push(resolve));
		try {
			return await load();
		} finally {
			// The next in line takes over this turn, so nobody can slip in between.
			const next = this.loadQueue.shift();
			if (next) next();
			else this.loading--;
		}
	}

	/** @internal Evict least recently used idle sessions above `maxLive`, never `keep`. */
	enforceBound(keep: LruSession): Promise<void> {
		// One at a time: loads that finish together would each work off the same surplus and unload each other.
		const trimmed = this.trimming.then(() => this.trim(keep));
		this.trimming = trimmed.catch(() => undefined);
		return trimmed;
	}

	private async trim(keep: LruSession): Promise<void> {
		for (const session of [...this.sessions.values()]) {
			if (this.liveCount <= this.options.maxLive) return;
			if (session !== keep) await session.evict();
		}
	}
}
