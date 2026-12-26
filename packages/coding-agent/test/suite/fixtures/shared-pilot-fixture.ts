/**
 * Pieces shared by the shared pilot suites: `pi` as a user runs it, the host started by
 * `pi shared-host`, a pane that runs `pi --shared-host` in a pty, and readers for the session file
 * and the control socket. Faux provider only; synthetic sessions only.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import xterm from "@xterm/headless";
import { expect } from "vitest";
import { makeTrustedRoot } from "../../fixtures/trusted-root.ts";

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const RELAY_SOURCE = join(PACKAGE_ROOT, "relay", "pi-relay.c");
/** `pi` as a user runs it: the bundle when the package is built, else the source entry. */
export const CLI = existsSync(join(PACKAGE_ROOT, "dist", "bundle", "cli.js"))
	? join(PACKAGE_ROOT, "dist", "bundle", "cli.js")
	: join(PACKAGE_ROOT, "src", "main.ts");
export const NODE = process.execPath;
const PTY_PANE = join(PACKAGE_ROOT, "test", "suite", "fixtures", "pty-pane.py");

export interface SessionEntry {
	readonly type: string;
	readonly id?: string;
	readonly [key: string]: unknown;
}

export interface Seat {
	readonly name: string;
	readonly sessionDir: string;
	readonly cwd: string;
	readonly home: string;
	readonly agentDir: string;
	readonly socketDir: string;
	env(extra: Record<string, string>): Record<string, string>;
}

export interface Status {
	readonly pid: number;
	readonly extensions: string;
	readonly extensionPaths: number;
	readonly seats: Array<{ clientId: string; sessionId: string; sessionFile: string; cwd: string; attached: boolean }>;
}

export interface Run {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface HostOptions {
	readonly faux?: boolean;
	readonly extensions?: "launcher" | "builtin";
	readonly extensionPaths?: readonly string[];
	/** The owner authority module. Defaults to the suite's test-only faux authority. */
	readonly authority?: string;
}

export interface Host {
	readonly socketPath: string;
	readonly start: Run;
	status(): Promise<Status>;
	pid(): Promise<number>;
	stop(): Promise<void>;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(
	probe: () => boolean | Promise<boolean>,
	what: string,
	timeoutMs = 20_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await probe()) return;
		await sleep(50);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/** A short-lived private root under a trusted parent (the product refuses one under a sticky /tmp or /dev/shm): Unix socket paths are limited to 108 bytes. */
export function makeRoot(): string {
	return makeTrustedRoot("pi-wire-");
}

export function makeSeat(root: string, name: string): Seat {
	const base = join(root, name);
	const seat = {
		name,
		sessionDir: join(base, "sessions"),
		cwd: join(base, "cwd"),
		home: join(base, "home"),
		agentDir: join(base, "agent"),
		socketDir: join(base, "sock"),
	};
	// 0700 whatever the umask: the product refuses a group- or world-writable ancestor of the socket directory or of the state home
	for (const dir of [seat.sessionDir, seat.cwd, seat.home, seat.agentDir])
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	mkdirSync(join(seat.home, ".local", "state"), { recursive: true, mode: 0o700 }); // the host's scratch lives under the state home, which it never creates
	mkdirSync(seat.socketDir, { recursive: true, mode: 0o700 });
	const path = process.env.PATH ?? "/usr/bin:/bin";
	return {
		...seat,
		env: (extra) => ({ PATH: path, HOME: seat.home, LANG: "C.UTF-8", TERM: "xterm-256color", ...extra }),
	};
}

export function sessionFileFor(seat: Seat, id: string): string {
	return join(seat.sessionDir, `2026-12-05T00-00-00-000Z_${id}.jsonl`);
}

/** Every complete JSONL entry of a session file. A line still being written is left out. */
export function readEntries(file: string): SessionEntry[] {
	if (!existsSync(file)) return [];
	const entries: SessionEntry[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line) as SessionEntry);
		} catch {
			// Partial trailing line.
		}
	}
	return entries;
}

export function entryIds(file: string): string[] {
	return readEntries(file)
		.map((entry) => entry.id)
		.filter((id): id is string => typeof id === "string");
}

export function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Runs `pi <args>` to the end. */
export function pi(args: readonly string[], env: Record<string, string>, cwd?: string): Run {
	const run = spawnSync(NODE, [CLI, ...args], { env, cwd, encoding: "utf8", timeout: 90_000 });
	return { code: run.status ?? -1, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

/** The suite's test-only authority: it admits the faux provider's models and nothing else. */
export const TEST_AUTHORITY = join(PACKAGE_ROOT, "test", "suite", "fixtures", "pilot-test-authority.mjs");

export function hostArgs(seat: Seat, options: HostOptions = {}): string[] {
	return [
		"shared-host",
		"--sessions",
		seat.sessionDir,
		"--socket-dir",
		seat.socketDir,
		"--agent-dir",
		seat.agentDir,
		"--extensions",
		options.extensions ?? "builtin",
		"--authority",
		options.authority ?? TEST_AUTHORITY,
		...(options.faux ? ["--faux"] : []),
		...(options.extensionPaths ?? []).flatMap((path) => ["--extension", path]),
	];
}

/** `pi shared-host` for this seat; the host keeps running after the command returns. */
export async function startHost(
	seat: Seat,
	options: HostOptions = {},
	env: Record<string, string> = {},
): Promise<Host> {
	const socketPath = join(seat.socketDir, "host.sock");
	const start = pi(hostArgs(seat, options), seat.env(env), seat.cwd);
	if (start.code !== 0)
		throw new Error(
			`pi shared-host exited ${start.code}:\n${start.stdout}${start.stderr}${hostLog(join(seat.socketDir, "host.sock"))}`,
		);
	const status = async () => JSON.parse(await control(socketPath, "status")) as Status;
	// The pid is read once and kept: a second stop() must not need the socket of a host that is gone.
	let owner: number | undefined;
	const pid = async () => {
		if (owner === undefined) owner = (await status()).pid;
		return owner;
	};
	return {
		socketPath,
		start,
		status,
		pid,
		stop: async () => {
			const ownerPid = await pid().catch(() => undefined);
			if (ownerPid === undefined) return;
			try {
				process.kill(ownerPid, "SIGTERM");
			} catch {
				// Already gone.
			}
			await waitUntil(() => !running(ownerPid), `host ${ownerPid} to exit`);
		},
	};
}

/** A second start must use the existing host instead of replacing it. */
export async function expectAlreadyServed(seat: Seat, host: Host, owner: number): Promise<void> {
	const restart = pi(hostArgs(seat, { faux: true }), seat.env({}), seat.cwd);
	expect(restart.code).toBe(0);
	expect(restart.stdout).toContain("already served");
	expect((await host.status()).pid).toBe(owner);
}

export function readProbeRows(path: string): string[][] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trimEnd()
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("\t"));
}

/** Two real panes with distinct cwd/env, one synthetic host, and a file of extension receipts. */
export async function openProbePanes(
	onFinish: (cleanup: () => void | Promise<void>) => void,
	extension: string,
	receiptVariable: string,
) {
	const root = makeRoot();
	onFinish(() => rmSync(root, { recursive: true, force: true }));
	const receiptPath = join(root, "receipts.txt");
	const seat = makeSeat(root, "a");
	const cwdB = join(root, "b-cwd");
	mkdirSync(cwdB, { mode: 0o700 });
	const host = await startHost(
		seat,
		{
			faux: true,
			extensions: "launcher",
			extensionPaths: [join(PACKAGE_ROOT, "test", "suite", "fixtures", extension)],
		},
		// An extension of a seat must not see this one.
		{ [receiptVariable]: join(root, "host-environment.txt") },
	);
	onFinish(host.stop);
	const attach = async (name: string, id: string, cwd: string) => {
		const env = seat.env({ RAM29_SEAT: name, [receiptVariable]: receiptPath });
		const pane = new Pane(relayArgs(host.socketPath, sessionFileFor(seat, id)), env, { cwd });
		onFinish(() => pane.close());
		await pane.waitFor(ATTACHED);
		return pane;
	};
	const paneA = await attach("a", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", seat.cwd);
	const paneB = await attach("b", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", cwdB);
	return { root, receiptPath, seat, cwdB, host, paneA, paneB };
}

/** Always on the screen of an attached pane: the context meter in the footer of Pi's own interface. */
export const ATTACHED = "(auto)";

export function relayArgs(socketPath: string, sessionFile: string, model = "faux/echo"): string[] {
	return ["--shared-host", socketPath, "--session", sessionFile, "--model", model];
}

export function control(socketPath: string, line: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let out = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.end(`${line}\n`));
		socket.on("data", (chunk: string) => {
			out += chunk;
		});
		socket.on("end", () => resolve(out.trim()));
		socket.on("error", (error) => reject(new Error(`${(error as Error).message}\n${hostLog(socketPath)}`)));
	});
}

/** The tail of the host's log next to a socket, for a failure message. */
export function hostLog(socketPath: string): string {
	try {
		return `--- host.log ---\n${readFileSync(join(socketPath, "..", "host.log"), "utf8").slice(-2000)}`;
	} catch {
		return "--- no host.log ---\n";
	}
}

export function openRequest(socketPath: string, request: object): Promise<string> {
	return control(socketPath, `open ${JSON.stringify(request)}`);
}

/** One frame as the relay sends it: [type u8][len u16 BE][payload]. */
export function frame(type: string, payload: string): Buffer {
	const body = Buffer.from(payload, "utf8");
	return Buffer.concat([Buffer.from([type.charCodeAt(0), body.length >> 8, body.length & 255]), body]);
}

/** A real pty running `pi <args>`; its output is parsed by a headless terminal emulator. */
export class Pane {
	readonly process: ChildProcessWithoutNullStreams;
	readonly exited: Promise<number>;
	private readonly screen: InstanceType<typeof xterm.Terminal>;

	constructor(
		args: readonly string[],
		env: Record<string, string>,
		options: { readonly columns?: number; readonly rows?: number; readonly cwd?: string } = {},
	) {
		const columns = options.columns ?? 100;
		const rows = options.rows ?? 30;
		this.screen = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 1000 });
		this.process = spawn("python3", [PTY_PANE, NODE, CLI, ...args], {
			env: { ...env, PANE_COLS: String(columns), PANE_ROWS: String(rows) },
			// A pane runs in its own directory: the relay sends that cwd to the host, and the host
			// writes it into the session header, exactly as a standalone pi would.
			cwd: options.cwd,
		});
		this.process.stdout.on("data", (data: Buffer) => this.screen.write(data));
		this.process.stderr.resume();
		this.exited = new Promise((resolve) => this.process.on("exit", (code) => resolve(code ?? -1)));
	}

	text(): string {
		const buffer = this.screen.buffer.active;
		const lines: string[] = [];
		for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
		return lines.join("\n");
	}

	waitFor(text: string, timeoutMs = 30_000): Promise<void> {
		return waitUntil(() => this.text().includes(text), `pane text ${JSON.stringify(text)}`, timeoutMs).catch(
			(error: Error) => {
				throw new Error(`${error.message}\n--- pane screen ---\n${this.text()}`);
			},
		);
	}

	async type(text: string): Promise<void> {
		this.send({ write: text });
		await sleep(50);
		this.send({ write: "\r" });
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
