/**
 * A real pty running the thin relay; its output is parsed by a headless terminal emulator.
 *
 * Shared by the shared-host suites that drive a pane end to end (the relay is a C program, so the
 * test needs a real terminal to talk to it).
 */
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import xterm from "@xterm/headless";
import { afterAll, afterEach } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { SharedClientContext, SharedHostedSession } from "../../../src/core/shared-session-host.ts";
import { SharedSessionHost } from "../../../src/core/shared-session-host.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { SharedSocketServer } from "../../../src/modes/shared-host/socket-server.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** The pty helper that runs the relay in a real terminal. */
export const PTY_PANE = join(here, "pty-pane.py");

/** The C relay the host talks to. */
export const RELAY_SOURCE = join(here, "../../../relay/pi-relay.c");

export async function waitUntil(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

export class RelayPane {
	readonly process: ChildProcessWithoutNullStreams;
	readonly exited: Promise<number>;
	private readonly screen: InstanceType<typeof xterm.Terminal>;
	private stderrText = "";
	private exitCode: number | null = null;

	constructor(relay: string, socketPath: string, grantFile: string, columns = 80, rows = 24) {
		this.screen = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 1000 });
		this.process = spawn("python3", [PTY_PANE, relay, socketPath, grantFile], {
			env: { ...process.env, PANE_COLS: String(columns), PANE_ROWS: String(rows) },
		});
		this.process.stdout.on("data", (data: Buffer) => this.screen.write(data));
		// Drain stderr so a traceback never fills the OS pipe buffer, and keep it for failure diagnostics.
		this.process.stderr.on("data", (data: Buffer) => {
			this.stderrText = (this.stderrText + data.toString("utf8")).slice(-16_384);
		});
		this.process.on("close", (code) => {
			this.exitCode = code;
		});
		// "close", not "exit": the last output has then arrived, and the empty write waits until it is on the screen.
		this.exited = new Promise((resolve) =>
			this.process.on("close", (code) => this.screen.write("", () => resolve(code ?? -1))),
		);
	}

	text(): string {
		const buffer = this.screen.buffer.active;
		const lines: string[] = [];
		for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
		return lines.join("\n");
	}

	/** Whether the program in the pane drew on the alternate screen and has not given the normal one back. */
	onAlternateScreen(): boolean {
		return this.screen.buffer.active.type === "alternate";
	}

	async waitFor(text: string, timeoutMs = 15_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!this.text().includes(text)) {
			if (this.exitCode !== null) {
				throw new Error(
					`Pane exited with code ${this.exitCode} before showing ${JSON.stringify(text)}; stderr: ${this.stderrText.slice(-500).trim()}`,
				);
			}
			if (Date.now() > deadline) {
				throw new Error(
					`Timed out waiting for pane text ${JSON.stringify(text)} (stderr: ${this.stderrText.slice(-500).trim()})`,
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}

	/** Type text and submit it, like a user in the pane. */
	async type(text: string): Promise<void> {
		this.send({ write: text });
		await new Promise((resolve) => setTimeout(resolve, 50));
		this.send({ write: "\r" });
	}

	/** Send a raw key sequence, for example Ctrl+C. */
	sendKey(sequence: string): void {
		this.send({ write: sequence });
	}

	resize(columns: number, rows: number): void {
		this.screen.resize(columns, rows);
		this.send({ resize: [columns, rows] });
	}

	kill(): void {
		this.send({ kill: true });
	}

	close(): void {
		if (this.process.exitCode === null) this.process.kill("SIGKILL");
	}

	private send(command: object): void {
		this.process.stdin.write(`${JSON.stringify(command)}\n`);
	}
}

/** One client of a pane host: how it opens its session, and what the test keeps from it. */
export interface PaneHostClient<T> {
	readonly clientId: string;
	open(
		context: SharedClientContext,
		root: string,
	): Promise<{ session: SharedHostedSession; value: T; cleanup?: () => void | Promise<void> }>;
}

export interface PaneHost<T> {
	/** The temporary directory with the socket, the grants and the sessions. */
	readonly root: string;
	readonly server: SharedSocketServer;
	/** What each client kept from its session, by client id. */
	readonly values: Map<string, T>;
	/** A pane in a real pty, attached with the grant file. */
	pane(grantFile: string, columns?: number, rows?: number): RelayPane;
	/** Write a one-use grant for a client. */
	grant(clientId: string): string;
}

/**
 * A host with one session per client, reachable through the thin relay in a real pty.
 *
 * The caller closes the host with `close()`; the fixture owns the panes it created.
 */
export async function startPaneHost<T>(options: {
	relay: string;
	clients: Array<PaneHostClient<T>>;
	/** Where the host's cleanup is registered; the host closes itself with it. */
	cleanups: Array<() => void | Promise<void>>;
}): Promise<PaneHost<T>> {
	const root = mkdtempSync(join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "pi-pane-"));
	const host = new SharedSessionHost();
	const values = new Map<string, T>();
	const clientCleanups: Array<() => void | Promise<void>> = [];
	const panes: RelayPane[] = [];
	for (const client of options.clients) {
		const cwd = join(root, `cwd-${client.clientId}`);
		mkdirSync(cwd);
		await host.register({
			clientId: client.clientId,
			secret: `secret-${client.clientId}`,
			cwd,
			env: { PATH: process.env.PATH },
			async open(context) {
				const opened = await client.open(context, root);
				values.set(client.clientId, opened.value);
				if (opened.cleanup) clientCleanups.push(opened.cleanup);
				return opened.session;
			},
		});
	}
	const socketPath = join(root, "host.sock");
	const server = await SharedSocketServer.listen({ host, socketPath, grantDir: join(root, "grants") });
	options.cleanups.push(async () => {
		for (const pane of panes) pane.close();
		await server.close();
		await host.close();
		for (const cleanup of clientCleanups.reverse()) await cleanup();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		server,
		values,
		pane(grantFile, columns, rows) {
			const opened = new RelayPane(options.relay, socketPath, grantFile, columns, rows);
			panes.push(opened);
			return opened;
		},
		grant: (clientId) => server.issueGrant({ clientId, secret: `secret-${clientId}` }),
	};
}

/**
 * A client of a pane host that opens a harness session in the host's workspace.
 *
 * `prepare` wires the session after it exists, for example the extension UI context a pane answers
 * through.
 */
export function harnessClient(options: {
	clientId: string;
	extensionFactories?: HarnessOptions["extensionFactories"];
	prepare?: (harness: Harness, context: SharedClientContext) => Promise<void>;
}): PaneHostClient<Harness> {
	return {
		clientId: options.clientId,
		async open(context, root) {
			const harness = await createHarness({
				cwd: context.cwd,
				sessionManager: SessionManager.create(context.cwd, join(root, "sessions")),
				extensionFactories: options.extensionFactories,
			});
			await options.prepare?.(harness, context);
			return { session: harness.session, value: harness, cleanup: () => harness.cleanup() };
		},
	};
}

/**
 * Build the C relay once per run.
 *
 * The relay is a C program, so the test compiles it; the caller removes the build directory.
 */
export function buildRelay(prefix: string): { relay: string; buildDir: string } {
	const buildDir = mkdtempSync(join(tmpdir(), prefix));
	const relay = join(buildDir, "pi-relay");
	execFileSync(process.env.CC ?? "cc", ["-O2", "-o", relay, RELAY_SOURCE]);
	return { relay, buildDir };
}

/** The shared setup of a suite that drives panes: the theme, the relay binary and the cleanups. */
export interface PaneSuite {
	readonly relay: string;
	readonly buildDir: string;
	readonly cleanups: Array<() => void | Promise<void>>;
}

/** The theme, the relay binary and the cleanups a relay pane suite needs. */
export function paneSuite(prefix: string): PaneSuite {
	initTheme("dark");
	const { relay, buildDir } = buildRelay(prefix);
	const cleanups: Array<() => void | Promise<void>> = [];
	afterAll(() => {
		rmSync(buildDir, { recursive: true, force: true });
	});
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});
	return { relay, buildDir, cleanups };
}
