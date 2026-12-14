/**
 * RS8-A through the real `pi shared-host` command (built bundle, real processes): leftover entries of the WRONG TYPE where the host keeps its log,
 * socket and lock never block it, a quiet peer is not a host, and `scratch-report` reads without changing anything. Every run has a hard
 * timeout, so a regression fails instead of hanging the suite.
 */
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI, hostArgs, makeRoot, makeSeat, NODE, type Seat, TEST_AUTHORITY } from "./fixtures/shared-pilot-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

describe("pi shared-host: entries of the wrong type, quiet peers, scratch-report", () => {
	const undo: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of undo.splice(0).reverse()) await step();
	});
	function seatOf(): { seat: Seat; root: string } {
		const root = makeRoot();
		undo.push(() => fs.rmSync(root, { recursive: true, force: true }));
		return { seat: makeSeat(root, "a"), root };
	}
	/** One CLI run with a hard timeout; `ms` shows it did not block. */
	function run(args: string[], seat: Seat, extraEnv: Record<string, string> = {}) {
		const started = Date.now();
		const result = spawnSync(NODE, [CLI, ...args], {
			env: seat.env(extraEnv),
			cwd: seat.cwd,
			encoding: "utf8",
			timeout: 40_000,
			killSignal: "SIGKILL",
		});
		return {
			code: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			ms: Date.now() - started,
			killed: result.error !== undefined,
		};
	}
	const host = (seat: Seat) => run(hostArgs(seat, { faux: true }), seat);

	it("a FIFO as host.log is refused with exit 64 and the CLI does not block", () => {
		const { seat } = seatOf();
		execFileSync("mkfifo", [join(seat.socketDir, "host.log")]);
		const result = host(seat);
		expect(result.killed).toBe(false);
		expect(result.code).toBe(64);
		expect(result.stderr).toContain("not a regular file");
		expect(fs.existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
	});

	it("a FIFO and a plain file as host.sock are refused with exit 64 before any open or probe", () => {
		const { seat } = seatOf();
		const sock = join(seat.socketDir, "host.sock");
		execFileSync("mkfifo", [sock]);
		for (const prepare of [
			() => undefined,
			() => {
				fs.rmSync(sock);
				fs.writeFileSync(sock, "x");
			},
		]) {
			prepare();
			const result = host(seat);
			expect(result.killed).toBe(false);
			expect(result.code).toBe(64);
			expect(result.stderr).toContain("is not a socket");
			expect(result.ms).toBeLessThan(20_000);
		}
		expect(fs.existsSync(join(seat.socketDir, "host.log"))).toBe(false);
	});

	it("a FIFO as the lock makes the host refuse to start (exit 70) without blocking, and the FIFO stays", () => {
		const { seat } = seatOf();
		const lock = join(seat.socketDir, "host.sock.lock");
		execFileSync("mkfifo", [lock]);
		const result = host(seat);
		expect(result.killed).toBe(false);
		expect(result.code).toBe(70);
		expect(fs.readFileSync(join(seat.socketDir, "host.log"), "utf8")).toContain(
			"cannot be read as a plain lock file",
		);
		expect(fs.lstatSync(lock).isFIFO()).toBe(true);
	});

	it("a socket directory under a sticky world-writable ancestor (mode 1777, like /tmp or /dev/shm) is refused with exit 64 before any log, lock or host", () => {
		const { seat, root } = seatOf();
		const open = join(root, "shm"); // a stand-in for /tmp or /dev/shm: sticky and world-writable
		fs.mkdirSync(open, { mode: 0o700 });
		fs.chmodSync(open, 0o1777);
		const socketDir = join(open, "sock");
		fs.mkdirSync(socketDir, { mode: 0o700 });
		const args = [
			"shared-host",
			"--sessions",
			seat.sessionDir,
			"--agent-dir",
			seat.agentDir,
			"--authority",
			TEST_AUTHORITY,
		];
		// a custom socket directory under it, then the default one (no --socket-dir) under this runtime dir
		const custom = run([...args, "--socket-dir", socketDir], seat);
		const runtime = run(args, seat, { XDG_RUNTIME_DIR: open });
		for (const result of [custom, runtime]) {
			expect(result.killed).toBe(false);
			expect(result.code).toBe(64);
			expect(result.stderr).toContain("group- or world-writable");
		}
		expect(fs.readdirSync(open)).toEqual(["sock"]); // no pi-shared-host directory, no log, no lock, no host
	});

	it("scratch-report refuses a 0700 scratch parent under a sticky world-writable ancestor (exit 64) and reports nothing", () => {
		const { seat, root } = seatOf();
		const open = join(root, "shm");
		fs.mkdirSync(open, { mode: 0o700 });
		fs.chmodSync(open, 0o1777);
		const parent = join(open, "scratch");
		fs.mkdirSync(parent, { mode: 0o700 });
		const result = run(["shared-host", "scratch-report", "--scratch-dir", parent, "--json"], seat);
		expect(result.code).toBe(64);
		expect(result.stderr).toContain("group- or world-writable");
		expect(result.stdout).toBe("");
	});

	it("a quiet peer on host.sock is not 'already served': the CLI ends in bounded time with a refusal", async () => {
		const { seat } = seatOf();
		const quiet = createServer((socket) => socket.on("error", () => undefined));
		await new Promise<void>((resolve) => quiet.listen(join(seat.socketDir, "host.sock"), resolve));
		undo.push(() => quiet.close());
		const result = await new Promise<ReturnType<typeof run>>((resolve) => setImmediate(() => resolve(host(seat))));
		expect(result.killed).toBe(false);
		expect(result.stdout).not.toContain("already served");
		expect(result.code).toBe(70); // the host itself refuses: a peer holds the socket
		expect(result.ms).toBeLessThan(35_000);
	});
});
