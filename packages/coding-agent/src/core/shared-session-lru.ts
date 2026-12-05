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
 * ponytail: the stand-in implements only the AgentSession members SharedSessionHost uses
 * (sessionId, sessionManager.getSessionId/getCwd/getEntries, subscribe, prompt, waitForIdle,
 * dispose), and is cast to AgentSession. A structural `SharedHostedSession` type for
 * `register.open` in shared-session-host.ts removes the cast; that change is requested from the
 * host owner. Entry reads of a cold session load the file transiently.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { AgentSession, AgentSessionEvent, AgentSessionEventListener } from "./agent-session.ts";
import { loadEntriesFromFile, type SessionEntry, type SessionHeader } from "./session-manager.ts";
import type { SharedClientContext } from "./shared-session-host.ts";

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
	private busy = 0;
	private closed = false;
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
			getEntries: () =>
				this.live
					? this.live.session.sessionManager.getEntries()
					: (loadEntriesFromFile(this.sessionFile).filter((entry) => entry.type !== "session") as SessionEntry[]),
		};
	}

	get isLive(): boolean {
		return this.live !== undefined;
	}

	subscribe(listener: AgentSessionEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async prompt(text: string): Promise<void> {
		this.busy++;
		try {
			const live = await this.ensureLive();
			await live.session.prompt(text);
		} finally {
			this.busy--;
			this.lastUsed = Date.now();
		}
	}

	async waitForIdle(): Promise<void> {
		await this.live?.session.waitForIdle();
	}

	dispose(): void {
		this.closed = true;
		const live = this.live;
		this.live = undefined;
		this.pool.forget(this);
		if (live) {
			live.unsubscribe();
			live.session.dispose();
			void live.release?.();
		}
	}

	async ensureLive(): Promise<Live> {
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
		const { session, release } = await this.pool.options.load(this.sessionFile, this.context);
		if (session.sessionManager.getSessionId() !== this.sessionId) {
			session.dispose();
			await release?.();
			throw new Error(`Loaded session ${session.sessionManager.getSessionId()} is not ${this.sessionId}`);
		}
		const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			for (const listener of this.listeners) listener(event);
		});
		this.live = { session, release, unsubscribe };
		await this.pool.enforceBound(this);
		return this.live;
	}

	/** Dispose the live session if nothing can be lost. Returns whether it was evicted. */
	async evict(): Promise<boolean> {
		const live = this.live;
		if (!live || this.busy > 0 || this.loading || !live.session.isIdle) return false;
		const manager = live.session.sessionManager;
		const entries = manager.getEntries();
		const last = entries.at(-1)?.id;
		if (manager.getLeafId() !== (last ?? null) || lastFileEntryId(this.sessionFile) !== last) return false;
		this.leafId = last;
		this.entryCount = entries.length;
		this.lastScreen = lastAssistantText(live.session, this.pool.screenChars);
		this.live = undefined;
		live.unsubscribe();
		live.session.dispose();
		await live.release?.();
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
	open(sessionFile: string): (context: SharedClientContext) => Promise<AgentSession> {
		return async (context) => {
			const session = new LruSession(this, sessionFile, context);
			if (this.sessions.has(session.sessionId)) throw new Error(`Session ${session.sessionId} is already open`);
			this.sessions.set(session.sessionId, session);
			return session as unknown as AgentSession;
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
