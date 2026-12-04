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
 * exists, and `attach({ after })` returns every entry written after the client's cursor.
 *
 * ponytail: in-process API only. No socket transport, launcher route or thin terminal client;
 * extensions are not audited for process-global state (getAgentDir reads env live).
 */
import { createHash, timingSafeEqual } from "node:crypto";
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

export interface SharedClientRegistration extends SharedClientCredentials {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Create the client's session. Its SessionManager must use `context.cwd`. */
	open(context: SharedClientContext): Promise<AgentSession>;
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
	/** Entries after `options.after`, or all entries when no cursor was given. */
	readonly missed: readonly SessionEntry[];
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	prompt(text: string): Promise<void>;
	/** Id of the latest entry: the cursor for the next attach. */
	cursor(): string | undefined;
	/** Stop delivery and refuse further input. Returns the cursor. The session keeps running. */
	detach(): string | undefined;
}

interface HostedClient {
	readonly secretDigest: Buffer;
	readonly context: SharedClientContext;
	readonly session: AgentSession;
	readonly unsubscribe: () => void;
	listeners?: Set<(event: AgentSessionEvent) => void>;
}

function digest(secret: string): Buffer {
	return createHash("sha256").update(secret).digest();
}

export class SharedSessionHost {
	private readonly clients = new Map<string, HostedClient>();
	private readonly registering = new Set<string>();

	async register(registration: SharedClientRegistration): Promise<void> {
		const { clientId, secret, cwd } = registration;
		if (!clientId || !secret || !cwd) throw new Error("Shared client registration needs clientId, secret and cwd");
		if (this.clients.has(clientId) || this.registering.has(clientId))
			throw new Error(`Shared client ${clientId} is already registered`);
		this.registering.add(clientId);
		try {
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
			if (session.sessionManager.getCwd() !== cwd || owner) {
				session.dispose();
				throw new Error(
					owner ? `Session ${sessionId} already has a writer` : `Shared client ${clientId} session cwd mismatch`,
				);
			}
			const hosted: HostedClient = {
				secretDigest: digest(secret),
				context,
				session,
				unsubscribe: session.subscribe((event) => {
					for (const listener of hosted.listeners ?? []) listener(event);
				}),
			};
			this.clients.set(clientId, hosted);
		} finally {
			this.registering.delete(clientId);
		}
	}

	attach(credentials: SharedClientCredentials, options: SharedAttachOptions = {}): SharedAttachment {
		const hosted = this.clients.get(credentials.clientId);
		// Same refusal for an unknown client and a wrong secret: no oracle for valid client ids.
		if (!hosted || !timingSafeEqual(hosted.secretDigest, digest(credentials.secret)))
			throw new Error("Shared client identity refused");
		if (hosted.listeners) throw new Error(`Shared client ${credentials.clientId} is already attached`);
		const entries = hosted.session.sessionManager.getEntries();
		let missed: SessionEntry[] = entries;
		if (options.after !== undefined) {
			const index = entries.findIndex((entry) => entry.id === options.after);
			if (index < 0) throw new Error(`Shared client ${credentials.clientId} sent an unknown cursor`);
			missed = entries.slice(index + 1);
		}
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		hosted.listeners = listeners;
		const { session, context } = hosted;
		const attached = () => hosted.listeners === listeners;
		const cursor = () => session.sessionManager.getEntries().at(-1)?.id;
		return {
			clientId: context.clientId,
			sessionId: session.sessionId,
			cwd: context.cwd,
			env: context.env,
			missed,
			subscribe(listener) {
				if (!attached()) throw new Error("Shared client is detached");
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			async prompt(text) {
				if (!attached()) throw new Error("Shared client is detached");
				await session.prompt(text);
			},
			cursor,
			detach() {
				// A stale detach from an earlier attachment cannot release a newer one.
				if (attached()) hosted.listeners = undefined;
				listeners.clear();
				return cursor();
			},
		};
	}

	async close(): Promise<void> {
		for (const hosted of this.clients.values()) {
			hosted.listeners = undefined;
			hosted.unsubscribe();
			await hosted.session.waitForIdle();
			hosted.session.dispose();
		}
		this.clients.clear();
	}
}
