/**
 * One host process, many clients: each client owns one AgentSession that the host keeps alive
 * across detach and reattach.
 *
 * Problem: a pane that runs its own Pi pays a whole runtime. Hosting the sessions in one process
 * removes that cost, but three things then break by default:
 * - identity: any caller that knows a session id could attach to it;
 * - environment: tools spawn with the host's live `process.env`, so every client sees one env;
 * - reconnect: a client that detaches mid-turn misses the entries written while it was gone.
 *
 * This module fixes those three for in-process clients. A client registers once with a secret,
 * its cwd and an env snapshot; `attach` checks the secret, at most one attachment per client
 * exists, and `attach({ after })` returns every entry written after the client's cursor. Events
 * that arrive before the first `subscribe` are buffered, so replay and live delivery have no gap.
 * Replay entries, messages and events are copies: a presentation cannot edit the host's transcript.
 *
 * ponytail: in-process API only. The env snapshot covers spawned tools, not Node extensions or
 * settings (extensions stay off); the one-writer check is per host process, not a file lock.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, AgentSessionEvent } from "./agent-session.ts";
import type { SessionEntry } from "./session-manager.ts";
import type { BashSpawnHook } from "./tools/bash.ts";

/** Session metadata the bash tool derives from the session itself; kept over the snapshot. */
const SESSION_ENV_KEYS = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

export interface SharedClientCredentials {
	readonly clientId: string;
	readonly secret: string;
}

export interface SharedClientContext {
	readonly clientId: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	/** Spawns tools with this client's env snapshot instead of the host's `process.env`. */
	readonly spawnHook: BashSpawnHook;
}

/** Resident AgentSession or its lazy stand-in; disposal may await resource release. */
export type SharedHostedSession = Omit<AgentSession, "dispose"> & {
	dispose(): void | Promise<void>;
	/**
	 * True while the session appends entries only through an attachment's `prompt` (an idle-evicted stand-in).
	 * The host then reads no entry at attach unless a cursor is given: the end of the replay window is read
	 * when `missed` is first read or the first prompt starts, and the tail comes from `getEntryTail`.
	 */
	readonly appendsOnlyOnPrompt?: boolean;
	/** Id of the latest entry without reading the transcript, for a session with `appendsOnlyOnPrompt`. */
	readonly getEntryTail?: () => string | undefined;
	/** Number of entries without reading the transcript, for a session with `appendsOnlyOnPrompt`. */
	readonly getEntryCount?: () => number;
};

export interface SharedClientRegistration extends SharedClientCredentials {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Create the client's session. Its SessionManager must use `context.cwd`. */
	open(context: SharedClientContext): Promise<SharedHostedSession>;
}

export interface SharedAttachOptions {
	/** Id of the last entry the client has. `missed` then holds every later entry. */
	readonly after?: string;
}

export interface SharedAttachment {
	readonly clientId: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	/** Entries after `options.after` up to attach time (all when no cursor), read on each access. */
	readonly missed: readonly SessionEntry[];
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	/** The session's current messages, for a presentation that redraws after (re)attach. */
	messages(): readonly AgentMessage[];
	prompt(text: string): Promise<void>;
	/** Id of the latest entry: the cursor for the next attach. */
	cursor(): string | undefined;
	/** Stop delivery and refuse further input. Returns the cursor. The session keeps running. */
	detach(): string | undefined;
}

interface AttachmentState {
	readonly listeners: Set<(event: AgentSessionEvent) => void>;
	/** Events from attach until the first subscribe, so none fall between replay and live delivery. */
	buffer?: AgentSessionEvent[];
	overflowed: boolean;
	/** The tail at detach (or host close); a detached handle reports this, never a newer owner's tail. */
	cursor?: string;
}

interface HostedClient {
	readonly secretDigest: Buffer;
	readonly context: SharedClientContext;
	readonly session: SharedHostedSession;
	readonly unsubscribe: () => void;
	current?: AttachmentState;
}

export interface SharedSessionHostOptions {
	/** A listener threw. Delivery to other listeners and the session's run continue. */
	onListenerError?: (clientId: string, error: unknown) => void;
}

const EVENT_BUFFER_LIMIT = 10_000;
/** Compared against when the client id is unknown, so both refusals do the same work. */
const UNKNOWN_CLIENT_DIGEST = randomBytes(32);

function digest(secret: string): Buffer {
	return createHash("sha256").update(secret).digest();
}

/** An independent copy: what a presentation receives must not alias host-owned session state. */
function copy<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		// Events can carry non-cloneable values (functions); their data part is JSON.
		return JSON.parse(JSON.stringify(value)) as T;
	}
}

/** Id of the latest entry. A deferred session answers it without reading its transcript (PORT-HARDEN F6). */
function tailOf(session: SharedHostedSession): string | undefined {
	return session.appendsOnlyOnPrompt ? session.getEntryTail?.() : session.sessionManager.getEntries().at(-1)?.id;
}

export class SharedSessionHost {
	private readonly options: SharedSessionHostOptions;
	private readonly clients = new Map<string, HostedClient>();
	private readonly registering = new Set<string>();
	private readonly pending = new Set<Promise<unknown>>();
	private closed = false;
	private closing: Promise<void> | undefined;

	constructor(options: SharedSessionHostOptions = {}) {
		this.options = options;
	}

	async register(registration: SharedClientRegistration): Promise<void> {
		const { clientId, secret, cwd } = registration;
		if (this.closed) throw new Error("Shared host is closed");
		if (!clientId || !secret || !cwd) throw new Error("Shared client registration needs clientId, secret and cwd");
		if (this.clients.has(clientId) || this.registering.has(clientId))
			throw new Error(`Shared client ${clientId} is already registered`);
		this.registering.add(clientId);
		const running = this.registerNow(registration);
		this.pending.add(running);
		try {
			await running;
		} finally {
			this.pending.delete(running);
			this.registering.delete(clientId);
		}
	}

	private async registerNow(registration: SharedClientRegistration): Promise<void> {
		const { clientId, secret, cwd } = registration;
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries(registration.env)) if (value !== undefined) env[key] = value;
		Object.freeze(env);
		let sessionId: string | undefined;
		const spawnHook: BashSpawnHook = (spawn) => {
			const sessionEnv = Object.fromEntries(
				SESSION_ENV_KEYS.filter((key) => spawn.env[key] !== undefined).map((key) => [key, spawn.env[key]]),
			);
			// The host knows the session even when the tool runs without an extension context.
			if (sessionId) sessionEnv.PI_SESSION_ID = sessionId;
			return { ...spawn, env: { ...env, ...sessionEnv } };
		};
		const context: SharedClientContext = Object.freeze({ clientId, cwd, env, spawnHook });
		const session = await registration.open(context);
		sessionId = session.sessionManager.getSessionId();
		const owner = [...this.clients.values()].find((client) => client.session.sessionId === sessionId);
		const refusal = this.closed
			? "Shared host is closed"
			: owner
				? `Session ${sessionId} already has a writer`
				: session.sessionManager.getCwd() !== cwd
					? `Shared client ${clientId} session cwd mismatch`
					: undefined;
		if (refusal) {
			await session.dispose();
			throw new Error(refusal);
		}
		const hosted: HostedClient = {
			secretDigest: digest(secret),
			context,
			session,
			unsubscribe: session.subscribe((event) => this.deliver(hosted, event)),
		};
		this.clients.set(clientId, hosted);
	}

	private deliver(hosted: HostedClient, event: AgentSessionEvent): void {
		const state = hosted.current;
		if (!state || state.overflowed) return;
		if (state.buffer) {
			if (state.buffer.length < EVENT_BUFFER_LIMIT) state.buffer.push(copy(event));
			else {
				state.buffer = undefined;
				state.overflowed = true;
			}
			return;
		}
		if (state.listeners.size === 0) return;
		const delivered = copy(event);
		for (const listener of state.listeners) {
			try {
				listener(delivered);
			} catch (error) {
				this.options.onListenerError?.(hosted.context.clientId, error);
			}
		}
	}

	attach(credentials: SharedClientCredentials, options: SharedAttachOptions = {}): SharedAttachment {
		if (this.closed) throw new Error("Shared host is closed");
		const hosted = this.clients.get(credentials.clientId);
		const matches = timingSafeEqual(hosted?.secretDigest ?? UNKNOWN_CLIENT_DIGEST, digest(credentials.secret));
		// Same refusal and the same work for an unknown client and a wrong secret.
		if (!hosted || !matches) throw new Error("Shared client identity refused");
		if (hosted.current) throw new Error(`Shared client ${credentials.clientId} is already attached`);
		const { session, context } = hosted;
		// PORT-HARDEN F6: a session that appends only through an attachment's prompt (an evicted stand-in) is
		// read by nobody at attach unless a cursor is given. After a restart, 50 panes attaching at once
		// parsed 50 transcripts for a replay that the thin presentation never reads.
		let start = 0;
		let end: number | undefined;
		if (options.after !== undefined) {
			const entries = session.sessionManager.getEntries();
			const index = entries.findIndex((entry) => entry.id === options.after);
			if (index < 0) throw new Error(`Shared client ${credentials.clientId} sent an unknown cursor`);
			start = index + 1;
			end = entries.length;
		} else if (session.appendsOnlyOnPrompt !== true) {
			// A session that appends on its own (live, mid-turn) fixes its boundary now.
			end = session.sessionManager.getEntries().length;
		}
		// Replay boundary and live delivery start in the same synchronous step: no event falls between them.
		// Entries are append-only, so [start, end) is read on demand and not retained by the attachment.
		// A deferred session gets its boundary when replay or the first prompt needs it: nothing else appends.
		const boundary = () => {
			if (end === undefined) end = session.getEntryCount?.() ?? session.sessionManager.getEntries().length;
			return end;
		};
		const state: AttachmentState = { listeners: new Set(), buffer: [], overflowed: false };
		hosted.current = state;
		const attached = () => hosted.current === state;
		const tail = () => tailOf(session);
		return {
			clientId: context.clientId,
			sessionId: session.sessionId,
			cwd: context.cwd,
			env: context.env,
			get missed() {
				return copy(session.sessionManager.getEntries().slice(start, boundary()));
			},
			subscribe(listener) {
				if (!attached()) throw new Error("Shared client is detached");
				if (state.overflowed) throw new Error("Shared client event buffer overflowed; reattach with your cursor");
				state.listeners.add(listener);
				const buffered = state.buffer;
				state.buffer = undefined;
				for (const event of buffered ?? []) listener(event);
				return () => state.listeners.delete(listener);
			},
			messages: () => copy(session.messages),
			prompt: async (text) => {
				// The replay window closes before input can append to it.
				boundary();
				if (this.closed || !attached()) throw new Error("Shared client is detached");
				await session.prompt(text);
			},
			cursor: () => (attached() ? tail() : state.cursor),
			detach() {
				// A stale detach from an earlier attachment cannot release a newer one.
				if (attached()) {
					state.cursor = tail();
					hosted.current = undefined;
				}
				state.listeners.clear();
				state.buffer = undefined;
				return state.cursor;
			},
		};
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		this.closing = this.closeNow();
		return this.closing;
	}

	private async closeNow(): Promise<void> {
		await Promise.allSettled(this.pending);
		const failures: unknown[] = [];
		for (const [clientId, hosted] of this.clients) {
			try {
				if (hosted.current) {
					hosted.current.cursor = tailOf(hosted.session);
					hosted.current = undefined;
				}
				hosted.unsubscribe();
				await hosted.session.waitForIdle();
				await hosted.session.dispose();
				this.clients.delete(clientId);
			} catch (error) {
				// Unknown release is not success. Still drain the other clients.
				failures.push(error);
			}
		}
		if (failures.length > 0) throw new AggregateError(failures, "Shared host release could not be confirmed");
	}
}
