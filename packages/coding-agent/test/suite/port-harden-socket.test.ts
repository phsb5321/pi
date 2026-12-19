import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { MAX_QUEUED_BYTES, SharedSocketServer } from "../../src/modes/shared-host/socket-server.ts";
import { leaveStaleSocket } from "../fixtures/stale-unix-socket.ts";
import { createHarness, type Harness } from "./harness.ts";

/** PORT-HARDEN (CHECK-SHARING-PORT REVIEW.md): socket transport findings F3, F4, F10, F11. */

function frame(type: number, payload: Buffer): Buffer {
	const head = Buffer.alloc(3);
	head[0] = type;
	head.writeUInt16BE(payload.length, 1);
	return Buffer.concat([head, payload]);
}

function resize(columns: number, rows: number): Buffer {
	const payload = Buffer.alloc(4);
	payload.writeUInt16BE(columns, 0);
	payload.writeUInt16BE(rows, 2);
	return frame(0x72, payload);
}

/** A relay without a pty: the same hello and frames as `relay/pi-relay.c`, over a plain socket. */
class Relay {
	readonly socket: Socket;
	readonly received: Buffer[] = [];

	private constructor(socket: Socket, grantFile: string, columns: number, rows: number) {
		this.socket = socket;
		socket.on("data", (chunk: Buffer) => this.received.push(chunk));
		socket.write(`${readFileSync(grantFile, "utf8")} ${columns} ${rows}\n`);
	}

	static open(socketPath: string, grantFile: string, columns = 80, rows = 24): Promise<Relay> {
		return new Promise((resolve, reject) => {
			const socket = connect(socketPath);
			socket.once("error", reject);
			socket.once("connect", () => {
				socket.off("error", reject);
				socket.on("error", () => {});
				resolve(new Relay(socket, grantFile, columns, rows));
			});
		});
	}

	get text(): string {
		return Buffer.concat(this.received).toString("utf8");
	}

	/** Resolves with the socket's end, as a relay that exits does. */
	get closed(): Promise<void> {
		return new Promise((resolve) => (this.socket.closed ? resolve() : this.socket.once("close", () => resolve())));
	}
}

describe("shared host socket transport: bounded output, size, path and grant handling", () => {
	let root: string;
	let host: SharedSessionHost;
	let server: SharedSocketServer;
	let socketPath: string;
	let a: Harness;

	beforeAll(async () => {
		initTheme("dark");
		root = mkdtempSync(join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "pi-port-harden-"));
		host = new SharedSessionHost();
		const cwd = join(root, "cwd-a");
		mkdirSync(cwd);
		await host.register({
			clientId: "a",
			secret: "secret-a",
			cwd,
			env: { PATH: process.env.PATH },
			async open(context) {
				a = await createHarness({
					cwd: context.cwd,
					sessionManager: SessionManager.create(context.cwd, join(root, "sessions")),
				});
				return a.session;
			},
		});
		socketPath = join(root, "host.sock");
		server = await SharedSocketServer.listen({ host, socketPath, grantDir: join(root, "grants") });
	});

	afterAll(async () => {
		await server.close();
		await host.close();
		await a?.cleanup();
		rmSync(root, { recursive: true, force: true });
	});

	const grant = () => server.issueGrant({ clientId: "a", secret: "secret-a" });

	it("clamps the pane size of the hello line and of a resize frame (F4)", async () => {
		const relay = await Relay.open(socketPath, grant(), 600, 150);
		try {
			await vi.waitFor(() => expect(server.size("a")).toBeDefined(), { timeout: 5000 });
			expect(server.size("a")).toEqual({ columns: 500, rows: 150 });
			relay.socket.write(resize(65535, 65535));
			await vi.waitFor(() => expect(server.size("a")?.rows).toBe(200), { timeout: 5000 });
			expect(server.size("a")).toEqual({ columns: 500, rows: 200 });
			// A pane without a size (hidden, minimized) keeps its last one.
			relay.socket.write(resize(0, 0));
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(server.size("a")).toEqual({ columns: 500, rows: 200 });
		} finally {
			relay.socket.destroy();
		}
		await vi.waitFor(() => expect(server.size("a")).toBeUndefined(), { timeout: 5000 });
	});

	it("bounds what it buffers for a relay that stops reading, and repaints when the relay reads again (F3)", async () => {
		const relay = await Relay.open(socketPath, grant(), 400, 200);
		try {
			await vi.waitFor(() => expect(server.size("a")?.columns).toBe(400), { timeout: 5000 });
			relay.socket.pause();
			const before = process.memoryUsage().arrayBuffers;
			let writes = 0;
			// Each resize repaints the whole 400x200 screen into a socket nobody reads.
			while (writes < 600 && !server.backpressure("a")?.paused) {
				relay.socket.write(resize(400 - (writes % 2), 200));
				writes++;
				await new Promise((resolve) => setTimeout(resolve, 12));
			}
			const growth = process.memoryUsage().arrayBuffers - before;
			const stats = server.backpressure("a");
			expect(stats?.paused).toBe(true);
			expect(stats?.dropped).toBeGreaterThan(0);
			expect(stats?.queued).toBeLessThanOrEqual(MAX_QUEUED_BYTES);
			// Unbounded, the host holds every dropped frame: the flood is several MiB.
			expect(growth).toBeLessThan(4 * 1024 * 1024);

			relay.socket.resume();
			await vi.waitFor(() => expect(server.backpressure("a")?.paused).toBe(false), { timeout: 10_000 });
			expect(server.backpressure("a")?.repaints).toBe(1);
			await vi.waitFor(
				() =>
					expect(
						Buffer.concat(relay.received).toString("utf8").includes(`shared session ${a.session.sessionId}`),
					).toBe(true),
				{ timeout: 5000 },
			);
		} finally {
			relay.socket.destroy();
		}
		await vi.waitFor(() => expect(server.size("a")).toBeUndefined(), { timeout: 5000 });
	}, 60_000);

	it("admits a relay whose grant arrives while the previous relay is still detaching (F11)", async () => {
		const first = await Relay.open(socketPath, grant(), 80, 24);
		try {
			await vi.waitFor(() => expect(server.size("a")?.columns).toBe(80), { timeout: 5000 });
			const second = await Relay.open(socketPath, grant(), 100, 30);
			try {
				// The old relay closes a moment after the new one presented its grant.
				await new Promise((resolve) => setTimeout(resolve, 60));
				first.socket.destroy();
				await vi.waitFor(() => expect(server.size("a")?.columns).toBe(100), { timeout: 10_000 });
				expect(second.socket.destroyed).toBe(false);
				expect(second.text).not.toContain("already attached");
				expect(second.text).not.toContain("grant refused");
			} finally {
				second.socket.destroy();
			}
		} finally {
			first.socket.destroy();
		}
		await vi.waitFor(() => expect(server.size("a")).toBeUndefined(), { timeout: 5000 });
	});

	it("refuses a second host on a live socket path and takes over a stale path or lock (F10)", async () => {
		const other = (path: string) =>
			SharedSocketServer.listen({
				host: new SharedSessionHost(),
				socketPath: path,
				grantDir: join(root, "grants-other"),
			});
		await expect(other(socketPath)).rejects.toThrow(/in use/);
		// The first host still owns the path.
		const relay = await Relay.open(socketPath, grant(), 90, 30);
		await vi.waitFor(() => expect(server.size("a")?.columns).toBe(90), { timeout: 5000 });
		relay.socket.destroy();
		await vi.waitFor(() => expect(server.size("a")).toBeUndefined(), { timeout: 5000 });

		// A path left by a host that is gone (a socket file nobody answers, its lock still there) is taken over.
		const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
		expect(dead.status).toBe(0);
		const stale = join(root, "stale.sock");
		leaveStaleSocket(stale);
		const lock = `${stale}.lock`;
		writeFileSync(lock, `${dead.pid} 1\n`);
		const second = await other(stale);
		expect(readFileSync(lock, "utf8")).toMatch(new RegExp(`^${process.pid} \\d+\\n$`)); // pid and start time
		await second.close();
		expect(exists(lock)).toBe(false);
		expect(exists(stale)).toBe(false);
	}, 30_000);
});

function exists(path: string): boolean {
	try {
		readFileSync(path, "utf8");
		return true;
	} catch {
		return false;
	}
}
