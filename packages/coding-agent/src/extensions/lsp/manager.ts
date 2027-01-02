/** The language servers of one workspace: started on the first file that needs them, stopped together. */

import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { LspClient, type LspRequestOptions, type LspServerConfig } from "./client.ts";
import { formatDefinition, formatHover, type LspFileDiagnostics } from "./format.ts";
import { languageIdForPath } from "./languages.ts";

export interface LspManagerOptions {
	servers: readonly LspServerConfig[];
	/** Workspace root; every server is started here. */
	root: string;
	initializeTimeoutMs?: number;
	requestTimeoutMs?: number;
	/** How long diagnostics are waited for per file. Default 1500ms. */
	diagnosticsTimeoutMs?: number;
}

/** What `diagnosticsForPaths` found: one entry per file a server answered for, and the paths no server covers. */
export interface LspDiagnosticsResult {
	files: LspFileDiagnostics[];
	skipped: string[];
}

const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 1_500;

export class LspManager {
	private readonly options: LspManagerOptions;
	/** Clients by server id and root, each a promise so a second file waits for the first start. */
	private readonly clients = new Map<string, Promise<LspClient | undefined>>();
	/** Why a server is unavailable, by server id. Kept so a missing binary is not retried per file. */
	private readonly failures = new Map<string, string>();

	constructor(options: LspManagerOptions) {
		this.options = options;
	}

	/** Why a configured server could not be used, by server id. */
	get startFailures(): ReadonlyMap<string, string> {
		return this.failures;
	}

	/** The server configured for a path, if any. */
	serverFor(path: string): LspServerConfig | undefined {
		const extension = extname(path).toLowerCase();
		return this.options.servers.find((server) => server.extensions.includes(extension));
	}

	/**
	 * Syncs each file from disk and collects its diagnostics. Files whose server is not configured or
	 * could not start come back as `skipped`; a server that fails mid-request reports nothing for its
	 * files rather than failing the whole call.
	 */
	async diagnosticsForPaths(paths: readonly string[], options: LspRequestOptions = {}): Promise<LspDiagnosticsResult> {
		const files: LspFileDiagnostics[] = [];
		const skipped: string[] = [];
		const timeoutMs = options.timeoutMs ?? this.options.diagnosticsTimeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS;
		await Promise.all(
			[...new Set(paths)].map(async (path) => {
				const client = await this.clientFor(path);
				if (!client) {
					skipped.push(path);
					return;
				}
				try {
					await syncDocument(client, path);
					files.push({ path, diagnostics: await client.diagnosticsFor(path, { ...options, timeoutMs }) });
				} catch {
					// A server that died or timed out leaves the file without diagnostics, not the call without a result.
					skipped.push(path);
				}
			}),
		);
		files.sort((a, b) => a.path.localeCompare(b.path));
		skipped.sort((a, b) => a.localeCompare(b));
		return { files, skipped };
	}

	/** Hover text at a zero-based line and character. Empty when no server covers the file or it knows nothing there. */
	async hover(path: string, line: number, character: number, options: LspRequestOptions = {}): Promise<string> {
		const client = await this.clientFor(path);
		if (!client) return "";
		await syncDocument(client, path);
		return formatHover(await client.hover(path, line, character, options));
	}

	/** Definition targets at a zero-based line and character, as `path:line:col` with 1-based display positions. */
	async definition(path: string, line: number, character: number, options: LspRequestOptions = {}): Promise<string[]> {
		const client = await this.clientFor(path);
		if (!client) return [];
		await syncDocument(client, path);
		return formatDefinition(await client.definition(path, line, character, options));
	}

	/** Stops every started server and forgets them, so a later call starts fresh ones. */
	async stopAll(): Promise<void> {
		const starting = [...this.clients.values()];
		this.clients.clear();
		await Promise.all(starting.map(async (pending) => (await pending)?.stop()));
	}

	/** The running client for a path, starting its server on first use. Undefined when none fits or it failed. */
	private clientFor(path: string): Promise<LspClient | undefined> {
		const config = this.serverFor(path);
		if (!config) return Promise.resolve(undefined);
		const key = `${config.id}\u0000${this.options.root}`;
		const existing = this.clients.get(key);
		if (existing) return existing;
		const starting = this.startClient(config);
		this.clients.set(key, starting);
		return starting;
	}

	private async startClient(config: LspServerConfig): Promise<LspClient | undefined> {
		const client = new LspClient({
			config,
			root: this.options.root,
			initializeTimeoutMs: this.options.initializeTimeoutMs,
			requestTimeoutMs: this.options.requestTimeoutMs,
		});
		try {
			await client.start();
			return client;
		} catch (error) {
			this.failures.set(config.id, error instanceof Error ? error.message : String(error));
			await client.stop().catch(() => undefined);
			return undefined;
		}
	}
}

/** Sends the file as it is on disk: the edit tools write before this runs, so the server sees the saved text. */
async function syncDocument(client: LspClient, path: string): Promise<void> {
	const text = await readFile(path, "utf8");
	client.openDocument(path, languageIdForPath(path), text);
	client.saveDocument(path);
}
