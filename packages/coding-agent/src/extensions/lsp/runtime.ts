/** What the tools and the after-edit hook share: the settings, the files they touched, and the manager. */

import type { LspServerConfig } from "./client.ts";
import { LspManager } from "./manager.ts";
import { DEFAULT_SERVERS } from "./servers.ts";

export interface LspExtensionOptions {
	/** Language servers to use. Defaults to {@link DEFAULT_SERVERS}. */
	servers?: readonly LspServerConfig[];
	/** Workspace root. Defaults to the session's working directory. */
	root?: string;
	/** Append diagnostics to `edit`, `write` and `patch` results without the `--lsp` flag. Default false. */
	autoDiagnosticsAfterEdit?: boolean;
	/** How long diagnostics are waited for per file. Default 1500ms. */
	diagnosticsTimeoutMs?: number;
	/** How long a server has to answer `initialize`. Default 10000ms. */
	initializeTimeoutMs?: number;
	/** How long a server has to answer any other request. Default 10000ms. */
	requestTimeoutMs?: number;
	/** Severities the after-edit note reports: 1 errors only, 2 errors and warnings. Default 2. */
	minSeverity?: number;
	/** Default 20. */
	maxPerFile?: number;
	/** Default 50. */
	maxTotal?: number;
}

export interface ResolvedLspOptions {
	servers: readonly LspServerConfig[];
	root: string;
	autoDiagnosticsAfterEdit: boolean;
	diagnosticsTimeoutMs: number;
	initializeTimeoutMs: number;
	requestTimeoutMs: number;
	minSeverity: number;
	maxPerFile: number;
	maxTotal: number;
}

const DEFAULTS = {
	autoDiagnosticsAfterEdit: false,
	diagnosticsTimeoutMs: 1_500,
	initializeTimeoutMs: 10_000,
	requestTimeoutMs: 10_000,
	minSeverity: 2,
	maxPerFile: 20,
	maxTotal: 50,
} as const;

export function resolveLspOptions(options: LspExtensionOptions, cwd: string): ResolvedLspOptions {
	return {
		servers: options.servers ?? DEFAULT_SERVERS,
		root: options.root ?? cwd,
		autoDiagnosticsAfterEdit: options.autoDiagnosticsAfterEdit ?? DEFAULTS.autoDiagnosticsAfterEdit,
		diagnosticsTimeoutMs: options.diagnosticsTimeoutMs ?? DEFAULTS.diagnosticsTimeoutMs,
		initializeTimeoutMs: options.initializeTimeoutMs ?? DEFAULTS.initializeTimeoutMs,
		requestTimeoutMs: options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
		minSeverity: options.minSeverity ?? DEFAULTS.minSeverity,
		maxPerFile: options.maxPerFile ?? DEFAULTS.maxPerFile,
		maxTotal: options.maxTotal ?? DEFAULTS.maxTotal,
	};
}

/** Holds the manager so no server is started until a tool or an edit asks for one. */
export class LspRuntime {
	readonly options: ResolvedLspOptions;
	/** Absolute paths the session's edit, write and patch calls changed. */
	readonly touched = new Set<string>();
	private started: LspManager | undefined;

	constructor(options: ResolvedLspOptions) {
		this.options = options;
	}

	/** The manager, created on first use. */
	get manager(): LspManager {
		this.started ??= new LspManager({
			servers: this.options.servers,
			root: this.options.root,
			initializeTimeoutMs: this.options.initializeTimeoutMs,
			requestTimeoutMs: this.options.requestTimeoutMs,
			diagnosticsTimeoutMs: this.options.diagnosticsTimeoutMs,
		});
		return this.started;
	}

	/** Stops every server. The next use starts fresh ones. */
	async stop(): Promise<void> {
		const manager = this.started;
		this.started = undefined;
		this.touched.clear();
		await manager?.stopAll();
	}
}
