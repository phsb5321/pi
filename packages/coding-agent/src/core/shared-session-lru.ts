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
 * first assistant message).
 *
 * Cold reads (PORT-HARDEN F6): a cold stand-in answers the leaf id and the entry count from its eviction
 * record while the file is unchanged, and otherwise from the file's index (`session-index.ts`: a sidecar
 * beside the transcript, never a full parse per attach). Entries are parsed only when a replay asks for them.
 *
 * Reload custody (PORT-HARDEN F7): the file's size and mtime are recorded at eviction. A reload of a file
 * that changed since then is refused: another process may hold it, and loading it would be a second writer.
 *
 * ponytail: the stand-in implements the AgentSession members SharedSessionHost uses
 * (sessionId, sessionManager.getSessionId/getCwd/getEntries, subscribe, prompt, waitForIdle,
 * dispose, messages, getCommands, prepareCommand, setSessionName, getAvailableThinkingLevels,
 * setThinkingLevel, abort), and is cast to AgentSession. A structural `SharedHostedSession` type for
 * `register.open` in shared-session-host.ts removes the cast; that change is requested from the
 * host owner. Entry reads of a cold session load the file transiently.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentSession, AgentSessionEvent, AgentSessionEventListener } from "./agent-session.ts";
import { SessionIndex } from "./session-index.ts";
import type { SessionEntry, SessionHeader } from "./session-manager.ts";
import type { SharedClientContext, SharedHostedSession } from "./shared-session-host.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";

export interface SessionLruLoad {
	/** A session whose SessionManager was opened on the given file. */
	readonly session: AgentSession;
	/** Frees what `load` created besides the session. Called after `session.dispose()`. */
	release?(): void | Promise<void>;
}

export interface SessionLruOptions {
	/** Most sessions kept loaded at once; the least recently used idle one is evicted first. */
	readonly maxLive: number;
	/** Create the session for `sessionFile`. Called on first use and after every eviction. */
	load(sessionFile: string, context: SharedClientContext): Promise<SessionLruLoad>;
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
}

const TAIL_BYTES = 64 * 1024;

function readHeader(file: string): SessionHeader {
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

/** Id of the last entry line in the file, or undefined when only the header is there. */
function lastFileEntryId(file: string): string | undefined {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - TAIL_BYTES);
		const buffer = Buffer.alloc(size - start);
		readSync(fd, buffer, 0, buffer.length, start);
		const lines = buffer
			.toString("utf8")
			.split("\n")
			.filter((line) => line.trim());
		const last = lines.at(-1);
		if (!last) return undefined;
		const entry = JSON.parse(last) as { type?: string; id?: string };
		return entry.type === "session" ? undefined : entry.id;
	} catch {
		// A last line longer than the tail window or a partial write: treat as not on disk.
		return undefined;
	} finally {
		closeSync(fd);
	}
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
	readonly sessionManager: { getSessionId(): string; getCwd(): string; getEntries(): SessionEntry[] };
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
	private readonly pool: SessionLru;
	private readonly context: SharedClientContext;

	constructor(pool: SessionLru, sessionFile: string, context: SharedClientContext) {
		this.pool = pool;
		this.context = context;
		const header = readHeader(sessionFile);
		this.sessionId = header.id;
		this.sessionFile = sessionFile;
		this.cwd = header.cwd;
		this.sessionManager = {
			getSessionId: () => this.sessionId,
			getCwd: () => this.cwd,
			getEntries: () => (this.live ? this.live.session.sessionManager.getEntries() : this.coldEntries()),
		};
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
		return this.live ? this.live.session.sessionManager.getEntries().length : this.coldEntryCount();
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
	 * - `messages` and `getCommands()` are reads: a cold stand-in answers `[]` and loads nothing. A cold
	 *   pane therefore lists the host's own commands; the session's commands appear once it is loaded.
	 * - `prepareCommand()` pins the session and loads it, and returns the release. The host holds the pin
	 *   across prepare and execute, so an eviction queued behind the same load cannot take the session a
	 *   command is about to mutate. The caller releases it in a `finally`.
	 * - the mutating members and the levels a mutation validates against require a loaded session and say
	 *   so when they are called cold.
	 * - `abort()` loads only when something can be running.
	 */
	get messages(): AgentMessage[] {
		return this.live ? this.live.session.messages : [];
	}

	getCommands(): SlashCommandInfo[] {
		return this.live ? this.live.session.getCommands() : [];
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
		this.requireLive("setSessionName").session.setSessionName(name);
	}

	getAvailableThinkingLevels(): ThinkingLevel[] {
		return this.requireLive("getAvailableThinkingLevels").session.getAvailableThinkingLevels();
	}

	setThinkingLevel(level: ThinkingLevel, options?: Parameters<AgentSession["setThinkingLevel"]>[1]): void {
		this.requireLive("setThinkingLevel").session.setThinkingLevel(level, options);
	}

	/**
	 * The session's own `/reload`, for a host command. It needs a loaded session like every other
	 * mutation: the host's `command()` calls `prepareCommand()` first, so the pin is already held.
	 */
	async reload(options?: Parameters<AgentSession["reload"]>[0]): Promise<void> {
		await this.requireLive("reload").session.reload(options);
	}

	/** The session's own compaction, for the host's `/compact` command. Same pin as every mutation. */
	async compact(customInstructions?: string): Promise<Awaited<ReturnType<AgentSession["compact"]>>> {
		return await this.requireLive("compact").session.compact(customInstructions);
	}

	async abort(): Promise<void> {
		// A cold stand-in cannot have a running turn: eviction needs an idle session, and a prompt in
		// flight keeps `busy` above zero or a load pending. Loading a session to abort nothing would
		// break the live bound.
		if (!this.live && this.busy === 0 && !this.loading) return;
		const live = await this.ensureLive();
		await live.session.abort();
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
				await live.session.prompt(text);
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
			live.session.dispose();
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
		// PORT-HARDEN F7: custody was checked once, at registration. After an eviction another process may
		// have taken the file (the stub path resumes `--session <file>` through the old launcher), and loading
		// it would be a second writer: a file that changed since the eviction is refused, not loaded.
		if (this.fileChangedSinceEviction())
			throw new Error(
				`Session ${this.sessionId} changed on disk since it was evicted; ${this.sessionFile} may have another writer`,
			);
		const { session, release } = await this.pool.options.load(this.sessionFile, this.context);
		if (this.closed) {
			// Disposal owns this late resource and is waiting for loading to settle.
			this.live = { session, release, unsubscribe: () => {} };
			throw new Error(`Session ${this.sessionId} is closed`);
		}
		if (session.sessionManager.getSessionId() !== this.sessionId) {
			session.dispose();
			await release?.();
			throw new Error(`Loaded session ${session.sessionManager.getSessionId()} is not ${this.sessionId}`);
		}
		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			for (const listener of this.listeners) listener(event);
		});
		const live = { session, release, unsubscribe };
		this.live = live;
		this.index?.close();
		this.index = undefined;
		await this.pool.enforceBound(this);
		if (this.closed) throw new Error(`Session ${this.sessionId} is closed`);
		return live;
	}

	/** Dispose the live session if nothing can be lost. Returns whether it was evicted. */
	async evict(): Promise<boolean> {
		const live = this.live;
		if (!live || this.closed || this.eviction || this.busy > 0 || this.loading || !live.session.isIdle) return false;
		// `busy` covers prompts from a pane. A run that an extension started settles without it.
		if (live.session.isSettling) return false;
		const manager = live.session.sessionManager;
		const entries = manager.getEntries();
		const last = entries.at(-1)?.id;
		if (manager.getLeafId() !== (last ?? null) || lastFileEntryId(this.sessionFile) !== last) return false;
		this.leafId = last;
		this.entryCount = entries.length;
		this.lastScreen = lastAssistantText(live.session, this.pool.screenChars);
		this.evictedFile = fileState(this.sessionFile);
		this.live = undefined;
		// Keep the reservation through teardown, even if a load or close races it.
		// A rejected release stays latched: the old resource is not known stopped.
		const eviction = Promise.resolve().then(async () => {
			live.unsubscribe();
			live.session.dispose();
			await live.release?.();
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

	constructor(options: SessionLruOptions) {
		if (!(options.maxLive >= 1)) throw new Error("SessionLru needs maxLive >= 1");
		this.options = options;
		this.screenChars = options.screenChars ?? 2000;
	}

	/** The `open` callback for `SharedSessionHost.register`: a cold session on `sessionFile`. */
	open(sessionFile: string): (context: SharedClientContext) => Promise<SharedHostedSession> {
		return async (context) => {
			const session = new LruSession(this, sessionFile, context);
			if (this.sessions.has(session.sessionId)) throw new Error(`Session ${session.sessionId} is already open`);
			this.sessions.set(session.sessionId, session);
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
		};
	}

	/** Load a session without input, for example when its pane gains focus. */
	async load(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`Unknown session ${sessionId}`);
		await session.ensureLive();
	}

	/** Evict every live session that is idle and fully on disk. Returns how many were evicted. */
	async evictIdle(): Promise<number> {
		let evicted = 0;
		for (const session of [...this.sessions.values()]) if (await session.evict()) evicted++;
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

	/** @internal Evict least recently used idle sessions above `maxLive`, never `keep`. */
	async enforceBound(keep: LruSession): Promise<void> {
		let live = this.liveCount;
		for (const session of [...this.sessions.values()]) {
			if (live <= this.options.maxLive) return;
			if (session !== keep && session.isLive && (await session.evict())) live--;
		}
	}
}
