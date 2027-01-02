/** One language-server subprocess: JSON-RPC over stdio, document sync, diagnostics, hover, definition. */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { encodeMessage, LspFramer } from "./framing.ts";
import {
	JSON_RPC_METHOD_NOT_FOUND,
	type JsonRpcMessage,
	type LspDefinition,
	type LspDiagnostic,
	type LspHover,
	normalizeUri,
	pathToUri,
} from "./protocol.ts";

/** A language server and the files it answers for. */
export interface LspServerConfig {
	id: string;
	command: string;
	args?: string[];
	/** Extensions with the dot, for example `[".ts", ".tsx"]`. */
	extensions: string[];
	/** Workspace root sent as `rootUri`. Defaults to the manager's root. */
	rootUri?: string;
	initializationOptions?: unknown;
	/** Added to the small environment the child gets; it never inherits the whole process environment. */
	env?: Record<string, string>;
}

export interface LspClientOptions {
	config: LspServerConfig;
	/** Workspace root: the child's working directory, and its `rootUri` when the config names none. */
	root: string;
	initializeTimeoutMs?: number;
	requestTimeoutMs?: number;
}

export interface LspRequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface LspExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: Error): void;
	/** Clears the request's timer and abort listener. */
	dispose(): void;
}

const DEFAULT_INITIALIZE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_DIAGNOSTICS_TIMEOUT_MS = 1_500;
const SHUTDOWN_REQUEST_TIMEOUT_MS = 3_000;
const EXIT_GRACE_MS = 1_500;
const STDERR_KEEP_BYTES = 4_096;

export class LspClient {
	readonly config: LspServerConfig;
	private readonly options: LspClientOptions;
	private readonly framer = new LspFramer();
	private readonly pending = new Map<number, PendingRequest>();
	/** Open documents by URI, with the version last sent to the server. */
	private readonly documents = new Map<string, { version: number; text: string }>();
	private readonly diagnostics = new Map<string, LspDiagnostic[]>();
	/** URIs whose diagnostics the server published after the last open or change. */
	private readonly published = new Set<string>();
	private readonly waiters = new Map<string, Set<(diagnostics: LspDiagnostic[]) => void>>();
	private child: ChildProcessWithoutNullStreams | undefined;
	private capabilities: Record<string, unknown> = {};
	private nextId = 1;
	private stderrTail = "";
	private stopping = false;
	/** Set once the server can no longer answer: it exited, failed to spawn, or broke the framing. */
	private failure: Error | undefined;
	private exit: LspExitInfo | undefined;

	constructor(options: LspClientOptions) {
		this.options = options;
		this.config = options.config;
	}

	/** How the process ended, once it has. */
	get exitInfo(): LspExitInfo | undefined {
		return this.exit;
	}

	/** Whether the server answers `textDocument/diagnostic` instead of pushing diagnostics. */
	get supportsPullDiagnostics(): boolean {
		return this.capabilities.diagnosticProvider !== undefined;
	}

	/** Spawns the server and completes the handshake. Rejects when it fails to start, exits, or initializes too slowly. */
	async start(): Promise<void> {
		const child = spawn(this.config.command, this.config.args ?? [], {
			cwd: this.options.root,
			env: childEnv(this.config.env),
		});
		this.child = child;
		child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-STDERR_KEEP_BYTES);
		});
		// A server that dies mid-write makes its pipes emit; the exit and error handlers below report it.
		for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => {});
		child.on("error", (error) => this.fail(error));
		child.on("exit", (code, signal) => {
			this.exit = { code, signal };
			this.fail(new Error(`${this.config.id} exited${describeExit(code, signal)}${this.stderrSuffix()}`));
		});
		const result = await this.request<{ capabilities?: Record<string, unknown> }>(
			"initialize",
			this.initializeParams(),
			{ timeoutMs: this.options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS },
		);
		this.capabilities = result?.capabilities ?? {};
		this.notify("initialized", {});
	}

	/** Sends a request and waits for its response. */
	request<T>(method: string, params?: unknown, options: LspRequestOptions = {}): Promise<T> {
		if (this.failure) return Promise.reject(this.failure);
		if (!this.child) return Promise.reject(new Error(`${this.config.id} is not running`));
		const id = this.nextId++;
		const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.abandon(id, new Error(`${this.config.id}: ${method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			const onAbort = () => this.abandon(id, new Error(`${this.config.id}: ${method} aborted`));
			options.signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				dispose: () => {
					clearTimeout(timer);
					options.signal?.removeEventListener("abort", onAbort);
				},
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	/** Sends a notification. Notifications to a server that is gone are dropped. */
	notify(method: string, params?: unknown): void {
		if (this.failure) return;
		this.send({ jsonrpc: "2.0", method, params });
	}

	/** Opens a document, or syncs it when it is already open. */
	openDocument(filePath: string, languageId: string, text: string): void {
		const uri = pathToUri(filePath);
		if (this.documents.has(uri)) {
			this.changeDocument(filePath, text);
			return;
		}
		this.documents.set(uri, { version: 1, text });
		this.published.delete(uri);
		this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
	}

	/** Replaces an open document's text and bumps its version. Does nothing for a document that is not open. */
	changeDocument(filePath: string, text: string): void {
		const uri = pathToUri(filePath);
		const document = this.documents.get(uri);
		if (!document) return;
		document.version += 1;
		document.text = text;
		this.published.delete(uri);
		this.notify("textDocument/didChange", {
			textDocument: { uri, version: document.version },
			contentChanges: [{ text }],
		});
	}

	/** Tells the server the file on disk now holds the document's text. */
	saveDocument(filePath: string): void {
		const uri = pathToUri(filePath);
		const document = this.documents.get(uri);
		if (!document) return;
		this.notify("textDocument/didSave", { textDocument: { uri }, text: document.text });
	}

	closeDocument(filePath: string): void {
		const uri = pathToUri(filePath);
		if (!this.documents.delete(uri)) return;
		this.diagnostics.delete(uri);
		this.published.delete(uri);
		this.notify("textDocument/didClose", { textDocument: { uri } });
	}

	/** The diagnostics last known for a file, without asking the server. */
	knownDiagnostics(filePath: string): LspDiagnostic[] {
		return this.diagnostics.get(pathToUri(filePath)) ?? [];
	}

	/**
	 * Diagnostics for a file: pulled with `textDocument/diagnostic` when the server offers that, else
	 * awaited from its pushed notifications. See {@link waitForDiagnostics} for how waiting ends.
	 */
	async diagnosticsFor(filePath: string, options: LspRequestOptions = {}): Promise<LspDiagnostic[]> {
		if (!this.supportsPullDiagnostics) return this.waitForDiagnostics(pathToUri(filePath), options);
		const uri = pathToUri(filePath);
		const report = await this.request<{ kind?: string; items?: LspDiagnostic[] }>(
			"textDocument/diagnostic",
			{ textDocument: { uri } },
			options,
		);
		// Wire input: an "unchanged" report carries no items, and a broken server may send neither.
		if (!Array.isArray(report?.items)) return this.diagnostics.get(uri) ?? [];
		this.store(uri, report.items);
		return report.items;
	}

	/**
	 * Resolves right away when the server published diagnostics for the URI after the last open or
	 * change, else when the next publication arrives. When the timeout passes first it resolves with
	 * the last known diagnostics, which is an empty array when the server never published any.
	 */
	waitForDiagnostics(uri: string, options: LspRequestOptions = {}): Promise<LspDiagnostic[]> {
		const key = normalizeUri(uri);
		if (this.published.has(key) || this.failure) return Promise.resolve(this.diagnostics.get(key) ?? []);
		return new Promise((resolve) => {
			const waiters = this.waiters.get(key) ?? new Set();
			this.waiters.set(key, waiters);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (diagnostics: LspDiagnostic[]) => {
				waiters.delete(finish);
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", giveUp);
				resolve(diagnostics);
			};
			const giveUp = () => finish(this.diagnostics.get(key) ?? []);
			timer = setTimeout(giveUp, options.timeoutMs ?? DEFAULT_DIAGNOSTICS_TIMEOUT_MS);
			waiters.add(finish);
			options.signal?.addEventListener("abort", giveUp, { once: true });
		});
	}

	/** Hover at a zero-based line and character, as LSP counts them. */
	hover(filePath: string, line: number, character: number, options: LspRequestOptions = {}): Promise<LspHover | null> {
		return this.request<LspHover | null>(
			"textDocument/hover",
			{ textDocument: { uri: pathToUri(filePath) }, position: { line, character } },
			options,
		);
	}

	/** Definition of the symbol at a zero-based line and character. */
	definition(
		filePath: string,
		line: number,
		character: number,
		options: LspRequestOptions = {},
	): Promise<LspDefinition> {
		return this.request<LspDefinition>(
			"textDocument/definition",
			{ textDocument: { uri: pathToUri(filePath) }, position: { line, character } },
			options,
		);
	}

	/**
	 * Shuts the server down: `shutdown`, then `exit`, then `SIGKILL` for a process that stays. Pending
	 * requests reject and every listener and timer is dropped, so nothing keeps the process alive.
	 */
	async stop(): Promise<void> {
		const child = this.child;
		if (!child || this.stopping) return;
		this.stopping = true;
		if (!this.failure) {
			await this.request("shutdown", undefined, { timeoutMs: SHUTDOWN_REQUEST_TIMEOUT_MS }).catch(() => undefined);
			this.notify("exit");
		}
		await this.waitForExit(child);
		this.child = undefined;
		this.fail(new Error(`${this.config.id} stopped`));
		child.stdout.removeAllListeners();
		child.stderr.removeAllListeners();
		child.removeAllListeners();
		child.unref();
	}

	/** A process that never spawned has no pid and emits no `exit`, so there is nothing to wait for. */
	private waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
		if (this.exit || child.pid === undefined) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_GRACE_MS);
			const done = () => {
				clearTimeout(timer);
				resolve();
			};
			child.once("exit", done);
			child.once("close", done);
		});
	}

	private send(message: JsonRpcMessage): void {
		const stdin = this.child?.stdin;
		if (!stdin?.writable) return;
		stdin.write(encodeMessage(message));
	}

	private receive(chunk: Buffer): void {
		let bodies: string[];
		try {
			bodies = this.framer.feed(chunk);
		} catch (error) {
			this.fail(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		for (const body of bodies) {
			// Wire input: a frame that is not JSON is dropped, the server keeps running.
			let message: JsonRpcMessage;
			try {
				message = JSON.parse(body) as JsonRpcMessage;
			} catch {
				continue;
			}
			this.dispatch(message);
		}
	}

	private dispatch(message: JsonRpcMessage): void {
		if (message.method !== undefined) {
			if (message.id === undefined || message.id === null) this.handleNotification(message.method, message.params);
			else this.answerServerRequest(message.id, message.method, message.params);
			return;
		}
		if (typeof message.id !== "number") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		pending.dispose();
		if (message.error) pending.reject(new Error(`${message.error.message} (${message.error.code})`));
		else pending.resolve(message.result);
	}

	private handleNotification(method: string, params: unknown): void {
		if (method !== "textDocument/publishDiagnostics") return;
		// Wire input: only a notification that names a file and carries a list is usable.
		const payload = params as { uri?: unknown; diagnostics?: unknown } | null;
		if (!payload || typeof payload.uri !== "string" || !Array.isArray(payload.diagnostics)) return;
		this.store(normalizeUri(payload.uri), payload.diagnostics as LspDiagnostic[]);
	}

	private store(uri: string, diagnostics: LspDiagnostic[]): void {
		this.diagnostics.set(uri, diagnostics);
		this.published.add(uri);
		const waiters = this.waiters.get(uri);
		if (!waiters) return;
		this.waiters.delete(uri);
		for (const waiter of [...waiters]) waiter(diagnostics);
	}

	/**
	 * Servers block on these requests during startup, so every one gets an answer: the defaults LSP
	 * allows, and MethodNotFound for anything this client does not implement.
	 */
	private answerServerRequest(id: number | string, method: string, params: unknown): void {
		if (method === "workspace/configuration") {
			this.send({ jsonrpc: "2.0", id, result: configurationResult(params) });
			return;
		}
		if (method === "client/registerCapability" || method === "client/unregisterCapability") {
			this.send({ jsonrpc: "2.0", id, result: null });
			return;
		}
		if (method === "window/workDoneProgress/create") {
			this.send({ jsonrpc: "2.0", id, result: null });
			return;
		}
		this.send({
			jsonrpc: "2.0",
			id,
			error: { code: JSON_RPC_METHOD_NOT_FOUND, message: `${method} is not supported by this client` },
		});
	}

	private abandon(id: number, error: Error): void {
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		pending.dispose();
		this.notify("$/cancelRequest", { id });
		pending.reject(error);
	}

	/** The server can no longer answer: every pending request rejects and every waiter gets what is known. */
	private fail(error: Error): void {
		if (this.failure) return;
		this.failure = error;
		for (const [id, pending] of [...this.pending]) {
			this.pending.delete(id);
			pending.dispose();
			pending.reject(error);
		}
		for (const [uri, waiters] of [...this.waiters]) {
			this.waiters.delete(uri);
			for (const waiter of [...waiters]) waiter(this.diagnostics.get(uri) ?? []);
		}
	}

	private stderrSuffix(): string {
		const tail = this.stderrTail.trim();
		return tail === "" ? "" : `: ${tail}`;
	}

	private initializeParams(): Record<string, unknown> {
		return {
			processId: process.pid,
			rootUri: this.config.rootUri ?? pathToUri(this.options.root),
			rootPath: this.options.root,
			workspaceFolders: [{ uri: this.config.rootUri ?? pathToUri(this.options.root), name: "workspace" }],
			initializationOptions: this.config.initializationOptions,
			capabilities: {
				workspace: { configuration: true, workspaceFolders: true },
				textDocument: {
					synchronization: { dynamicRegistration: false, didSave: true },
					publishDiagnostics: { relatedInformation: true, versionSupport: true },
					diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
					hover: { dynamicRegistration: false, contentFormat: ["markdown", "plaintext"] },
					definition: { dynamicRegistration: false, linkSupport: true },
				},
			},
		};
	}
}

/** One result per requested item, as `workspace/configuration` demands; this client configures nothing. */
function configurationResult(params: unknown): unknown[] {
	// Wire input: a server may send no items at all.
	const items = (params as { items?: unknown } | null)?.items;
	return Array.isArray(items) ? items.map(() => ({})) : [];
}

/** Language servers need a shell environment, not Pi's: only these variables and what the config adds. */
function childEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const name of ["PATH", "HOME", "TMPDIR", "LANG", "SystemRoot", "USERPROFILE", "TEMP"]) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return { ...env, ...extra };
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
	return signal === null ? ` with code ${code}` : ` on ${signal}`;
}
