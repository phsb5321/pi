/**
 * The part of the MCP integration that talks to servers: connections, transports, and OAuth
 * sign-in. It pulls in the MCP client, so index.ts loads it through runtime.lazy.ts only when a
 * server is configured.
 */

import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	type AuthProvider,
	type CallToolResult,
	JSON_RPC_ERROR_CODES,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	McpAuthRequiredError,
	McpClient,
	McpError,
	McpHttpError,
	McpInitializeRejectedError,
	type McpProtocolMode,
	type McpRequestOptions,
	McpSessionExpiredError,
	McpTimeoutError,
	type Tool as McpTool,
	type McpTransport,
	type ReadResourceResult,
	type Resource,
	type ResourceTemplate,
	STATELESS_PROTOCOL_VERSION,
	StdioTransport,
	StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import {
	type McpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	type McpOAuthSettings,
	type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import { VERSION } from "../../config.ts";
import { getMcpIdleTimeoutSeconds } from "../../core/mcp-servers.ts";
import {
	resolveConfigValueOrThrow,
	resolveHeadersOrThrow,
	type ScopedConfigValueOptions,
	seatConfigScope,
} from "../../core/resolve-config-value.ts";
import { sliceTail } from "../../core/tools/truncate.ts";
import type { McpServerConfig, McpServerEntry, McpStdioServerConfig } from "./config.ts";
import type { McpServerLog } from "./log.ts";
import { createMcpAuthProvider, type McpOAuthCredentialStore } from "./oauth.ts";
import type { McpResourceServer } from "./resources.ts";
import type { McpToolCaller } from "./tools.ts";

export { McpSignInCancelledError } from "@earendil-works/pi-mcp/oauth";
export { McpServerLog } from "./log.ts";
export { McpOAuthCredentialStore, signInMcpServer } from "./oauth.ts";

const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2_000;
/** Delays between attempts to connect to an HTTP server that failed with a transient error. */
const CONNECT_RETRY_DELAYS_MS = [250, 1_000];
/** A hold re-arms the idle clock at this many times the idle interval, never longer than this. */
const HOLD_INTERVAL_FACTOR = 4;
const MAX_HOLD_INTERVAL_MS = 5 * 60_000;
/**
 * Delays before reopening the tool change subscription of a server on MCP 2026-07-28 after it ended,
 * by the number of ends in a row. A subscription open longer than the last delay resets the count;
 * after the last delay, tool changes are not followed until the next connection.
 */
const LISTEN_RETRY_DELAYS_MS = [1_000, 5_000, 30_000];
/**
 * Bounds `server/discover` of a stdio server started again after it rejected `initialize`. It already
 * answered once; a legacy server that ignores the request must not hold up the error.
 */
const RESTART_CONNECT_TIMEOUT_MS = 10_000;

/**
 * `disconnected`: the connection dropped (for example the stdio server exited); the next call
 * reconnects. `idle`: no connection on purpose (the idle timeout closed it, or a `lazy` server was not
 * started); its tools are still offered and the next call connects.
 */
export type ServerState = "connecting" | "connected" | "idle" | "disconnected" | "needs-auth" | "failed" | "closed";

/** What a connection offered, kept to register a `lazy` server's tools without starting it. */
export interface ServerSnapshot {
	tools: McpTool[];
	hasResources: boolean;
	instructions?: string;
}

export type McpTransportFactory = (
	entry: McpServerEntry,
	cwd: string,
	authProvider: AuthProvider | undefined,
	/** Environment of the session. In a shared host it is the seat's, not `process.env`. */
	env: Readonly<NodeJS.ProcessEnv>,
) => McpTransport;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Network failures and overloaded or restarting servers, which are worth another attempt. */
function isTransientError(error: unknown): boolean {
	if (error instanceof McpHttpError) {
		return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501);
	}
	return error instanceof TypeError;
}

function signInRequiredMessage(entry: McpServerEntry): string {
	const provider = "url" in entry.config ? entry.config.auth?.provider : undefined;
	return `MCP server "${entry.name}" requires sign-in. Run ${provider ? `/login ${provider}` : "/mcp"} to sign in.`;
}

/** HTTP servers authenticate with OAuth unless the config supplies an `Authorization` header or `auth`. */
function usesOAuth(entry: McpServerEntry): boolean {
	const { config } = entry;
	if (!("url" in config) || config.auth) return false;
	return !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
}

/** `~` and `~/…` (also `~\…` on Windows) name the home directory, like in a shell. */
function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return join(homedir(), value.slice(2));
	}
	return value;
}

export function isStdioConfig(config: McpServerConfig): config is McpStdioServerConfig {
	return !("url" in config);
}

/** A hosted seat resolves `$VAR` and `!command` values in its own environment and directory. */
function configScope(cwd: string, env: Readonly<NodeJS.ProcessEnv>): ScopedConfigValueOptions | undefined {
	return env === process.env ? undefined : seatConfigScope(cwd, env);
}

export function createDefaultTransport(
	entry: McpServerEntry,
	cwd: string,
	authProvider: AuthProvider | undefined,
	sessionEnv: Readonly<NodeJS.ProcessEnv> = process.env,
): McpTransport {
	const { config, name } = entry;
	const scope = configScope(cwd, sessionEnv);
	if (!isStdioConfig(config)) {
		return new StreamableHttpTransport({
			url: config.url,
			headers: resolveHeadersOrThrow(config.headers, `MCP server "${name}"`, undefined, scope),
			authProvider,
		});
	}
	const env: Record<string, string> = { ...seatConfigScope(cwd, sessionEnv).env };
	for (const [key, value] of Object.entries(config.env ?? {})) {
		env[key] = resolveConfigValueOrThrow(value, `MCP server "${name}" env "${key}"`, undefined, scope);
	}
	return new StdioTransport({
		command: expandHome(config.command),
		args: config.args?.map(expandHome),
		cwd: resolve(cwd, expandHome(config.cwd ?? ".")),
		env,
		inheritEnv: false,
		stderr: "pipe",
	});
}

/** Servers that do not implement `resources/templates/list` have no templates. */
async function withoutTemplates<T>(list: () => Promise<T>, empty: T): Promise<T> {
	try {
		return await list();
	} catch (error) {
		if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return empty;
		throw error;
	}
}

function listTemplates(client: McpClient, options: McpRequestOptions = {}): Promise<ResourceTemplate[]> {
	return withoutTemplates(() => client.listResourceTemplates(options), []);
}

/** One configured server. Reconnects lazily when a call finds the connection gone. */
export class McpServerConnection implements McpToolCaller, McpResourceServer {
	readonly entry: McpServerEntry;
	state: ServerState = "connecting";
	error: string | undefined;
	tools: McpTool[] = [];
	/**
	 * Whether the server offers resources, which the resource tools list and read on demand. They are
	 * not listed at connect: listing every resource can take long (a large drive, say).
	 */
	hasResources = false;
	/** Server instructions from `initialize`, describing its tools as a group. */
	instructions: string | undefined;
	/** Last OAuth challenge from the server; sign-in uses its resource metadata URL and scope. */
	challenge: OAuthChallenge | undefined;
	private client: McpClient | undefined;
	private opening: Promise<McpClient> | undefined;
	private readonly memoryOwners = new Set<object>();
	private readonly releasedOwners = new WeakSet<object>();
	private ownershipKnown = false;
	private uncertainEffects = false;
	private memoryRelease?: Promise<{ disposition: string; reason: string }>;
	private terminalClose?: Promise<boolean>;
	private readonly clientClosures = new WeakMap<McpClient, Promise<void>>();
	/** The transport of each client, so a refused close can be retried on the transport itself (F12). */
	private readonly clientTransports = new WeakMap<McpClient, McpTransport>();
	private readonly pendingClosures = new Set<Promise<void>>();
	/** Aborted by `close()`; cancels a connect in progress, including the wait between retries. */
	private readonly shutdown = new AbortController();
	/** Stderr of the last stdio server that failed to connect. */
	private stderrTail: string | undefined;
	private readonly cwd: string;
	private readonly env: Readonly<NodeJS.ProcessEnv>;
	private readonly createTransport: McpTransportFactory;
	private readonly resolveSpawnEntry: (() => McpServerEntry) | undefined;
	private launchedEntry: McpServerEntry | undefined;
	private readonly authProvider: McpAuthProvider | undefined;
	private readonly onTools: (connection: McpServerConnection, launchedEntry?: McpServerEntry) => void;
	private readonly onChange: ((connection: McpServerConnection) => void) | undefined;
	private readonly log: McpServerLog | undefined;
	/** Requests in flight; a connection with any is never idle. */
	private inflight = 0;
	private reconnecting = 0;
	private idleTimer: NodeJS.Timeout | undefined;
	/** A later call waits for the old child to stop before starting another one. */
	private closingIdle: Promise<void> | undefined;
	/**
	 * A refused idle close (F12): the old helper may still be running, so the server stays off until a
	 * reconnect proves the transport is gone. `ownershipKnown` and `uncertainEffects` are the values from
	 * before the refused close, restored once the close is proven.
	 */
	private idleCloseLatch:
		| {
				client: McpClient;
				transport: McpTransport | undefined;
				error: string;
				doubt: { ownershipKnown: boolean; uncertainEffects: boolean };
		  }
		| undefined;
	/** What a refused close doubted, recorded where the doubt is created (F12). */
	private refusedCloseDoubt: { ownershipKnown: boolean; uncertainEffects: boolean } | undefined;
	private readonly isSessionSettled: (() => boolean | undefined) | undefined;
	private readonly idleMs: number | undefined;

	constructor(options: {
		entry: McpServerEntry;
		/** Explicit session ownership, independent of idle connection policy. */
		lifecycleOwner?: object;
		/** Fleet default for servers without an explicit per-server option. */
		retainIdleConnections?: boolean;
		/** The owner is settled. Undefined means its state is unavailable. */
		isSessionSettled?: () => boolean | undefined;
		cwd: string;
		/** Environment of the session. Default: `process.env`. */
		env?: Readonly<NodeJS.ProcessEnv>;
		createTransport: McpTransportFactory;
		/** Resolve an authorized launch recipe only when creating a transport. */
		resolveSpawnEntry?: () => McpServerEntry;
		credentials: McpOAuthCredentialStore;
		/** The current token of a pi provider, for servers with `auth.provider`. */
		providerToken?: (provider: string) => Promise<string | undefined>;
		onTools: (connection: McpServerConnection, launchedEntry?: McpServerEntry) => void;
		/** Called when `state`, `error`, or `tools` change. */
		onChange?: (connection: McpServerConnection) => void;
		/** Receives the server's log messages (`notifications/message`). */
		log?: McpServerLog;
	}) {
		this.entry = options.entry;
		if (options.lifecycleOwner) {
			this.memoryOwners.add(options.lifecycleOwner);
			this.ownershipKnown = true;
		}
		this.cwd = options.cwd;
		this.env = options.env ?? process.env;
		this.createTransport = options.createTransport;
		this.resolveSpawnEntry = options.resolveSpawnEntry;
		this.onTools = options.onTools;
		this.onChange = options.onChange;
		this.log = options.log;
		this.isSessionSettled = options.isSessionSettled;
		const closeWhenIdle = this.entry.closeWhenIdle ?? !options.retainIdleConnections;
		const idleSeconds = closeWhenIdle ? getMcpIdleTimeoutSeconds(this.entry.config) : undefined;
		this.idleMs = idleSeconds === undefined ? undefined : idleSeconds * 1000;
		const url = this.oauthUrl;
		const provider = "url" in this.entry.config ? this.entry.config.auth?.provider : undefined;
		this.authProvider = url
			? createMcpAuthProvider({
					serverUrl: url,
					store: options.credentials.forServer(this.entry.name, url),
					settings: () => this.oauthSettings(),
					onChallenge: (challenge) => {
						this.challenge = challenge;
					},
				})
			: provider
				? // Read on every request, so the provider's refreshes apply; MCP stores no copy.
					{ token: async () => options.providerToken?.(provider), settled: async () => {} }
				: undefined;
	}

	get name(): string {
		return this.entry.name;
	}

	private get closed(): boolean {
		return this.shutdown.signal.aborted;
	}

	get timeoutMs(): number {
		return (this.entry.config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
	}

	/** Server URL when the server authenticates with OAuth. */
	get oauthUrl(): string | undefined {
		return usesOAuth(this.entry) && "url" in this.entry.config ? this.entry.config.url : undefined;
	}

	oauthSettings(): McpOAuthSettings {
		const oauth = "url" in this.entry.config ? this.entry.config.oauth : undefined;
		if (!oauth) return {};
		return {
			clientId: oauth.clientId,
			clientSecret:
				oauth.clientSecret === undefined
					? undefined
					: resolveConfigValueOrThrow(
							oauth.clientSecret,
							`MCP server "${this.entry.name}" oauth.clientSecret`,
							undefined,
							configScope(this.cwd, this.env),
						),
			callbackPort: oauth.callbackPort,
			callbackUrl: oauth.callbackUrl,
			scope: oauth.scope,
			clientName: oauth.clientName,
			clientRegistration: oauth.clientRegistration,
			authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
		};
	}

	/**
	 * Start without a connection, offering the tools of an earlier one (`lazy` servers). The state is
	 * `idle`; the first request connects, and the connection's own tool list replaces this one.
	 */
	seed(snapshot: ServerSnapshot): void {
		this.tools = snapshot.tools;
		this.hasResources = snapshot.hasResources;
		this.instructions = snapshot.instructions;
		this.state = "idle";
		this.error = undefined;
		this.onTools(this);
		this.changed();
	}

	/** A transport is open, opening or closing, or the server may still run after a refused close. */
	get holdsTransport(): boolean {
		return (
			this.client !== undefined ||
			this.opening !== undefined ||
			this.closingIdle !== undefined ||
			this.idleCloseLatch !== undefined ||
			this.pendingClosures.size > 0
		);
	}

	snapshot(): ServerSnapshot {
		return { tools: this.tools, hasResources: this.hasResources, instructions: this.instructions };
	}

	/** Restart the idle clock; it fires only when no request is in flight. */
	private touchIdle(): void {
		if (this.idleMs === undefined || this.closed) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => void this.closeIfIdle(), this.idleMs);
		// The timer must never keep the process alive.
		this.idleTimer.unref();
	}

	/**
	 * A hold re-arms the idle clock at a longer interval (F13): the hold is a decision to look again
	 * later, not a decision to stop watching. Without it a hold ends the watch for the whole session.
	 */
	private rearmIdle(): void {
		if (this.idleMs === undefined || this.closed) return;
		clearTimeout(this.idleTimer);
		const interval = Math.min(this.idleMs * HOLD_INTERVAL_FACTOR, MAX_HOLD_INTERVAL_MS);
		this.idleTimer = setTimeout(() => void this.closeIfIdle(), interval);
		this.idleTimer.unref();
	}

	private async closeIfIdle(): Promise<void> {
		if (this.closed) return;
		const client = this.client;
		// No client: nothing to close, and the next connect arms the clock again.
		if (!client) return;
		if (this.opening) {
			// A connect in progress owns the next check.
			this.rearmIdle();
			return;
		}
		const optedIn = this.entry.closeWhenIdle === true;
		if (optedIn && (!this.ownershipKnown || this.uncertainEffects || this.memoryRelease)) {
			this.rearmIdle();
			return;
		}
		const settled = optedIn ? this.isSessionSettled?.() : true;
		if (settled === undefined) {
			// The session's state is unavailable: hold, and look again later.
			this.rearmIdle();
			return;
		}
		if (!settled || this.inflight > 0 || this.pendingClosures.size > 0 || (optedIn && this.memoryOwners.size !== 1)) {
			this.touchIdle();
			return;
		}
		const closing = this.closeClientOnce(client);
		this.closingIdle = closing;
		this.client = undefined;
		this.state = "idle";
		this.error = undefined;
		this.changed();
		try {
			await closing;
			this.closingIdle = undefined;
		} catch (error) {
			// The old helper may still be running: keep the server off (F12). A reconnect retries the
			// close and releases the latch only when the transport is really gone.
			if (!this.closed) {
				this.idleCloseLatch = {
					client,
					transport: this.clientTransports.get(client),
					error: `Idle close failed: ${errorMessage(error)}`,
					doubt: this.refusedCloseDoubt ?? { ownershipKnown: false, uncertainEffects: true },
				};
				this.state = "failed";
				this.error = this.idleCloseLatch.error;
				this.changed();
			}
		}
	}

	/**
	 * Release the latch of a refused idle close (F12). The client's own close drops its transport, so the
	 * retry closes the transport directly; only a proven close releases the latch and the doubts it caused.
	 */
	private async releaseIdleCloseLatch(): Promise<void> {
		const latch = this.idleCloseLatch;
		if (!latch) return;
		if (!latch.transport) throw new Error("Idle close latch cannot be released: the transport is unknown");
		await latch.transport.close();
		this.idleCloseLatch = undefined;
		this.closingIdle = undefined;
		// The old transport is gone: the ownership and effect doubts its refused close caused are resolved.
		this.ownershipKnown = latch.doubt.ownershipKnown;
		this.uncertainEffects = latch.doubt.uncertainEffects;
	}

	/** Raw client compatibility cannot prove exclusive lifecycle ownership. */
	getClient(): Promise<McpClient> {
		if (this.ownershipKnown && this.memoryOwners.size === 0)
			return Promise.reject(new Error("MCP lifecycle has no active owner"));
		this.ownershipKnown = false;
		return this.acquireClient();
	}

	/** Startup discovery does not expose a raw client. */
	async ensureConnected(): Promise<void> {
		const end = this.beginOperation();
		try {
			await this.acquireClient(true);
		} finally {
			end();
		}
	}

	/** Retain an additional exact owner, never resurrect a released identity. */
	retainMemoryOwner(owner: object): boolean {
		if (!this.ownershipKnown || this.closed || this.memoryRelease || this.releasedOwners.has(owner)) return false;
		this.memoryOwners.add(owner);
		return true;
	}

	/** Read ownership evidence without initiating any teardown. */
	memoryOwnership() {
		return {
			known: this.ownershipKnown,
			clients: this.memoryOwners.size,
			inFlight: this.inflight,
			opening: this.opening !== undefined,
			uncertainEffects: this.uncertainEffects,
			releasing: this.memoryRelease !== undefined,
		};
	}

	/** Only an explicit owner release can reach this path; no timer or startup caller invokes it. */
	releaseForMemory(owner: object): Promise<{ disposition: string; reason: string }> {
		const hold = (reason: string) => Promise.resolve({ disposition: "held", reason });
		if (!this.ownershipKnown) return hold("unknown-ownership");
		if (!this.memoryOwners.has(owner) && !this.releasedOwners.has(owner)) return hold("unknown-owner");
		if (this.memoryRelease) return this.memoryRelease;
		this.memoryOwners.delete(owner);
		this.releasedOwners.add(owner);
		if (this.memoryOwners.size) return hold("active-owners");
		if (this.inflight || this.opening || this.pendingClosures.size) return hold("in-flight");
		if (this.uncertainEffects) return hold("uncertain-effects");
		if (this.closed) return hold("external-shutdown-unverified");
		this.memoryRelease = Promise.resolve().then(async () => {
			try {
				if (!(await this.closeTerminal())) throw new Error("unverified terminal close");
				return { disposition: "released", reason: "zero-owners-zero-inflight" };
			} catch {
				this.ownershipKnown = false;
				this.uncertainEffects = true;
				return { disposition: "held", reason: "close-failed-effect-unknown" };
			}
		});
		return this.memoryRelease;
	}

	private beginOperation(reconnect = false): () => void {
		if (this.closed || this.memoryRelease) throw new Error("MCP server is shut down");
		if (this.ownershipKnown && this.memoryOwners.size === 0) throw new Error("MCP lifecycle has no active owner");
		if (this.reconnecting || (reconnect && this.inflight)) {
			// Another operation can use a replacement before the old close settles.
			this.ownershipKnown = false;
			if (this.refusedCloseDoubt) this.refusedCloseDoubt.ownershipKnown = false;
			if (this.idleCloseLatch) this.idleCloseLatch.doubt.ownershipKnown = false;
		}
		if (reconnect) this.reconnecting++;
		this.inflight++;
		return () => {
			if (reconnect) this.reconnecting--;
			this.inflight--;
			this.touchIdle();
		};
	}

	private acquireClient(discoveringAtStartup = false): Promise<McpClient> {
		if (this.closed || this.memoryRelease)
			return Promise.reject(new Error(`MCP server "${this.entry.name}" is shut down`));
		// A refused idle close keeps the server off (F12): the old helper may still be running.
		if (this.idleCloseLatch) return Promise.reject(new Error(this.idleCloseLatch.error));
		if (this.client?.connectionState === "connected") return Promise.resolve(this.client);
		// Publish before the first synchronous change callback can reenter discovery.
		this.opening ??= Promise.resolve()
			.then(async () => {
				if (this.closingIdle) await this.closingIdle;
				return this.open(discoveringAtStartup);
			})
			.finally(() => {
				this.opening = undefined;
			});
		return this.opening;
	}

	callTool(name: string, args: Record<string, unknown>, options: McpRequestOptions): Promise<CallToolResult> {
		return this.withClient((client) => client.callTool(name, args, options));
	}

	readResource(uri: string, options: McpRequestOptions): Promise<ReadResourceResult> {
		return this.withClient((client) => client.readResource(uri, options), true);
	}

	resourcesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourcesResult> {
		return this.withClient((client) => client.listResourcesPage(cursor, options), true);
	}

	resourceTemplatesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourceTemplatesResult> {
		return this.withClient(
			(client) =>
				withoutTemplates(() => client.listResourceTemplatesPage(cursor, options), { resourceTemplates: [] }),
			true,
		);
	}

	allResources(options: McpRequestOptions): Promise<Resource[]> {
		return this.withClient((client) => client.listResources(options), true);
	}

	allResourceTemplates(options: McpRequestOptions): Promise<ResourceTemplate[]> {
		return this.withClient((client) => listTemplates(client, options), true);
	}

	/**
	 * Run a request, reconnecting when needed. `readOnly` requests are retried once after a transient
	 * HTTP error; tool calls are not, since they may have run.
	 */
	private async withClient<T>(run: (client: McpClient) => Promise<T>, readOnly = false): Promise<T> {
		const end = this.beginOperation();
		try {
			return await this.runWithClient(run, readOnly);
		} finally {
			end();
		}
	}

	private async runWithClient<T>(run: (client: McpClient) => Promise<T>, readOnly: boolean): Promise<T> {
		for (let attempt = 1; ; attempt++) {
			const client = await this.acquireClient();
			try {
				return await run(client);
			} catch (error) {
				if (readOnly && attempt === 1 && error instanceof McpHttpError && isTransientError(error)) {
					await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_DELAYS_MS[0]));
					continue;
				}
				if (error instanceof McpSessionExpiredError && attempt === 1) {
					// The server no longer knows the session (restart, deploy), so it did not run the request.
					// Retry once on a new session. The old client is detached but not closed: closing would
					// fail its other in-flight calls, which instead get the same 404 and retry the same way.
					if (this.client === client) {
						this.ownershipKnown = false;
						this.client = undefined;
					}
					continue;
				}
				if (!readOnly) this.uncertainEffects = true;
				if (!this.needsSignIn(error)) throw error;
				await this.dropClient(client);
				this.markNeedsAuth();
				throw new Error(signInRequiredMessage(this.entry));
			}
		}
	}

	/** Connect again with fresh credentials, for example after signing in. */
	async reconnect(): Promise<void> {
		const end = this.beginOperation(true);
		try {
			await this.opening?.catch(() => undefined);
			// A refused idle close is retried here; only a proven close releases the latch (F12).
			await this.releaseIdleCloseLatch();
			if (this.client) {
				const exclusive = this.inflight === 1 && this.memoryOwners.size === 1 && this.pendingClosures.size === 0;
				await this.dropClient(this.client, exclusive);
			}
			await this.acquireClient();
		} finally {
			end();
		}
	}

	/** Disconnect after the stored credentials were removed. */
	async signOut(): Promise<void> {
		const end = this.beginOperation();
		try {
			await this.opening?.catch(() => undefined);
			if (this.client) await this.dropClient(this.client);
			if (!this.closed) this.markNeedsAuth();
		} finally {
			end();
		}
	}

	/** OAuth servers that still reject the request after a refresh need the user to sign in again. */
	private needsSignIn(error: unknown): boolean {
		return (
			error instanceof McpOAuthAuthorizationRequiredError ||
			(this.authProvider !== undefined && error instanceof McpAuthRequiredError)
		);
	}

	private markNeedsAuth(): void {
		this.state = "needs-auth";
		this.error = undefined;
		this.changed();
	}

	private changed(): void {
		this.onChange?.(this);
	}

	private async dropClient(client: McpClient, exclusiveReconnect = false): Promise<void> {
		if (this.client === client) {
			// A single owner keeps its known ownership only across an orderly reconnect.
			// A refused close still marks ownership unknown in closeClientOnce.
			if (!exclusiveReconnect) this.ownershipKnown = false;
			this.client = undefined;
		}
		await this.closeClientOnce(client).catch(() => undefined);
	}

	/** All close callers observe the first transport-close outcome. */
	private closeClientOnce(client: McpClient): Promise<void> {
		let closing = this.clientClosures.get(client);
		if (!closing) {
			closing = Promise.resolve()
				.then(() => client.close())
				.catch((error) => {
					// The transport may still be running: keep what was known before this doubt (F12).
					this.refusedCloseDoubt = {
						ownershipKnown: this.ownershipKnown,
						uncertainEffects: this.uncertainEffects,
					};
					this.ownershipKnown = false;
					this.uncertainEffects = true;
					throw error;
				});
			this.clientClosures.set(client, closing);
			this.pendingClosures.add(closing);
			const done = () => {
				this.pendingClosures.delete(closing!);
			};
			void closing.then(done, done);
		}
		return closing;
	}

	private async open(discoveringAtStartup: boolean): Promise<McpClient> {
		if (this.closed) throw new Error("MCP server is shut down");
		this.state = "connecting";
		this.changed();
		const retries = "url" in this.entry.config ? CONNECT_RETRY_DELAYS_MS : [];
		const configured = this.entry.config.protocol;
		let protocol: McpProtocolMode = configured ?? "auto";
		/** Set once a stdio server was started again with the stateless revision; reported if that fails too. */
		let rejected: McpInitializeRejectedError | undefined;
		for (let attempt = 0; ; ) {
			this.stderrTail = undefined;
			try {
				return await this.connectOnce(
					discoveringAtStartup,
					protocol,
					rejected ? RESTART_CONNECT_TIMEOUT_MS : undefined,
				);
			} catch (error) {
				// A stdio server that only speaks the stateless revision may exit after rejecting `initialize`
				// (rmcp servers do), or refuse it on that process; start it once more with that revision.
				// Not after a timeout: that server ignores requests it does not know.
				const restart =
					configured === undefined &&
					!rejected &&
					!("url" in this.entry.config) &&
					error instanceof McpInitializeRejectedError &&
					!(error.discoverError instanceof McpTimeoutError);
				if (restart && !this.closed) {
					rejected = error;
					protocol = STATELESS_PROTOCOL_VERSION;
					continue;
				}
				const reported = rejected ?? error;
				const delay = retries[attempt++];
				if (this.closed || delay === undefined || !isTransientError(error)) {
					throw this.connectFailed(reported);
				}
				await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
				if (this.closed) throw this.connectFailed(reported);
			}
		}
	}

	private async connectOnce(
		discoveringAtStartup: boolean,
		protocol: McpProtocolMode,
		connectTimeoutMs?: number,
	): Promise<McpClient> {
		const log = this.log;
		const client = new McpClient({
			name: "pi",
			version: VERSION,
			protocol,
			requestTimeoutMs: this.timeoutMs,
			...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs: Math.min(connectTimeoutMs, this.timeoutMs) }),
			roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }],
			// Servers on the stateless revision send log messages only for requests that ask for them.
			...(log ? { logLevel: "info" as const } : {}),
		});
		if (log) client.onNotification("notifications/message", (params) => log.write(this.entry.name, params));
		// Closing the client fails its pending initialize or discovery requests and closes the transport.
		// Memoized: a second `client.close()` returns before the first finished closing the transport.
		const closeClient = () => this.closeClientOnce(client).catch(() => undefined);
		this.shutdown.signal.addEventListener("abort", closeClient, { once: true });
		let transport: McpTransport | undefined;
		try {
			// A startup cache miss is eager discovery, even for a server configured as lazy.
			const launchedEntry = (discoveringAtStartup ? undefined : this.resolveSpawnEntry?.()) ?? this.entry;
			transport = this.createTransport(launchedEntry, this.cwd, this.authProvider, this.env);
			await client.connect(transport);
			client.onNotification("notifications/tools/list_changed", () => {
				void this.refreshTools(client);
			});
			const stdio = transport instanceof StdioTransport ? transport : undefined;
			client.onClose(() => this.handleClientClose(client, stdio));
			// Servers without the tools capability (prompts or resources only) do not answer tools/list.
			const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
			if (this.closed) throw new Error("shut down while connecting");
			if (client.connectionState !== "connected") throw new Error("connection closed during setup");
			this.client = client;
			this.clientTransports.set(client, transport);
			this.launchedEntry = launchedEntry;
			this.tools = tools;
			this.hasResources = client.serverCapabilities?.resources !== undefined;
			this.instructions = client.instructions?.trim() || undefined;
			this.state = "connected";
			this.error = undefined;
			this.touchIdle();
			this.onTools(this, launchedEntry);
			this.changed();
			if (client.protocolVersion === STATELESS_PROTOCOL_VERSION && client.serverCapabilities?.tools?.listChanged) {
				void this.watchToolChanges(client);
			}
			return client;
		} catch (error) {
			await closeClient();
			if (transport instanceof StdioTransport) {
				this.stderrTail = sliceTail(transport.stderr.trim(), STDERR_TAIL_CHARS) || undefined;
			}
			throw error;
		} finally {
			this.shutdown.signal.removeEventListener("abort", closeClient);
		}
	}

	private connectFailed(error: unknown): Error {
		if (this.needsSignIn(error) && !this.closed) {
			this.markNeedsAuth();
			return new Error(signInRequiredMessage(this.entry));
		}
		this.state = this.closed ? "closed" : "failed";
		this.error = this.stderrTail ? `${errorMessage(error)}\n${this.stderrTail}` : errorMessage(error);
		this.changed();
		return new Error(`MCP server "${this.entry.name}" failed to connect: ${this.error}`);
	}

	/** The transport dropped. The next call reconnects; until then the status shows why. */
	private handleClientClose(client: McpClient, stdio: StdioTransport | undefined): void {
		if (this.closingIdle || this.client !== client || this.closed) return;
		this.ownershipKnown = false;
		this.client = undefined;
		this.state = "disconnected";
		const stderr = stdio ? sliceTail(stdio.stderr.trim(), STDERR_TAIL_CHARS) : undefined;
		this.error = stderr ? `Connection closed\n${stderr}` : "Connection closed";
		this.changed();
	}

	/**
	 * Servers on MCP 2026-07-28 send tool list changes only on a `subscriptions/listen` stream. Keep one
	 * open while `client` is the connection, reopen it when it ends, and refresh the tools after
	 * reopening: changes in between were missed.
	 */
	private async watchToolChanges(client: McpClient): Promise<void> {
		const current = () => this.client === client && !this.closed && client.connectionState === "connected";
		const lastDelay = LISTEN_RETRY_DELAYS_MS[LISTEN_RETRY_DELAYS_MS.length - 1] ?? 0;
		let ends = 0;
		for (let opened = 0; current(); opened++) {
			const openedAt = Date.now();
			try {
				const subscription = await client.listen({ toolsListChanged: true }, { signal: this.shutdown.signal });
				if (!subscription.notifications.toolsListChanged) {
					subscription.close();
					return;
				}
				if (opened > 0) void this.refreshTools(client);
				await subscription.closed;
			} catch {
				// A failed subscription is reopened below, like one that ended.
			}
			ends = Date.now() - openedAt > lastDelay ? 1 : ends + 1;
			const delay = LISTEN_RETRY_DELAYS_MS[ends - 1];
			if (delay === undefined || !current()) return;
			await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
		}
	}

	private async refreshTools(client: McpClient): Promise<void> {
		if (this.closed || this.memoryRelease || (this.ownershipKnown && this.memoryOwners.size === 0)) return;
		const end = this.beginOperation();
		try {
			const tools = await client.listTools();
			if (this.client !== client || this.closed) return;
			this.tools = tools;
			this.onTools(this, this.launchedEntry);
		} catch (error) {
			if (!this.closed) this.error = `Failed to refresh tools: ${errorMessage(error)}`;
		} finally {
			end();
		}
		if (!this.closed) this.changed();
	}

	/** Publish the terminal close latch before callbacks; join detached and initializing transports. */
	private closeTerminal(): Promise<boolean> {
		if (this.terminalClose) return this.terminalClose;
		const client = this.client;
		const opening = this.opening;
		this.terminalClose = Promise.resolve().then(async () => {
			const outcomes = await Promise.allSettled([
				...this.pendingClosures,
				client ? this.closeClientOnce(client) : undefined,
				// The refused transport of a latched idle close is closed again here (F12).
				this.idleCloseLatch?.transport?.close(),
				opening?.catch(() => undefined),
			]);
			await this.authProvider?.settled();
			return outcomes.every((outcome) => outcome.status === "fulfilled") && !this.uncertainEffects;
		});
		clearTimeout(this.idleTimer);
		this.shutdown.abort();
		this.client = undefined;
		this.state = "closed";
		this.changed();
		return this.terminalClose;
	}

	/** Application shutdown joins the first close and any outstanding credential persistence. */
	async close(): Promise<void> {
		await this.closeTerminal();
	}
}
