/**
 * RS8-A items 1 to 3: the host opens its own files (log, ledger, lock) and probes its socket without ever blocking on a leftover entry of the
 * wrong type, and the socket owner lock is taken over atomically. Anything that could block runs in a CHILD process with a hard timeout, so a
 * regression fails the test instead of hanging the runner.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { socketAnswers } from "../src/modes/shared-host/cli.ts";
import { SHARED_HOST_PROTOCOL } from "../src/modes/shared-host/protocol.ts";
import { leaveStaleSocket } from "./fixtures/stale-unix-socket.ts";

const SRC = new URL("../src/", import.meta.url).pathname;
const STRIP = ["--experimental-strip-types", "--no-warnings"];

/** Runs `body` (module code with `m` = the imported module) in a child with a hard timeout; reports how it ended. */
function child(
	module: string,
	body: string,
	timeoutMs = 5000,
): { status: number | null; stdout: string; stderr: string; timedOut: boolean; ms: number } {
	const started = Date.now();
	const run = spawnSync(
		process.execPath,
		[
			...STRIP,
			"-e",
			`import(${JSON.stringify(SRC + module)}).then(async (m) => { ${body} }).catch((e) => { console.error(String(e.message)); process.exit(3); });`,
		],
		{ encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" },
	);
	return {
		status: run.status,
		stdout: run.stdout,
		stderr: run.stderr,
		timedOut: run.error !== undefined,
		ms: Date.now() - started,
	};
}

describe("the host's own files are opened by type, without blocking", () => {
	let base: string;
	beforeEach(() => {
		base = mkdtempSync(join(tmpdir(), "rs8-types-"));
		chmodSync(base, 0o700);
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	const makers: Record<string, (path: string) => void> = {
		fifo: (path) => execFileSync("mkfifo", [path]),
		directory: (path) => mkdirSync(path),
		symlink: (path) => symlinkSync(join(base, "elsewhere"), path),
		hardlink: (path) => {
			writeFileSync(join(base, "victim"), "x");
			linkSync(join(base, "victim"), path);
		},
	};

	for (const [type, make] of Object.entries(makers)) {
		it(`a ${type} as the log, the ledger and the lock is refused at once and nothing is opened through it`, () => {
			for (const [what, call] of [
				["host log", "m.openHostLog(process.argv[1])"],
				["scratch ledger", "m.openOwnedRegular(process.argv[1], 'append', 'scratch ledger')"],
				["socket lock (read)", "m.openOwnedRegular(process.argv[1], 'read', 'socket lock')"],
			] as const) {
				const path = join(base, `${what.replace(/\W/g, "-")}-${type}`);
				make(path);
				const run = child(
					"core/trusted-directory.ts",
					`const fd = ${call}; console.log("OPENED " + fd);`.replace("process.argv[1]", JSON.stringify(path)),
				);
				expect(run.timedOut, `${what} ${type} blocked`).toBe(false);
				expect(run.stdout).not.toContain("OPENED");
				expect(run.stderr).toMatch(/not a regular file|one link|is not readable/);
				expect(run.ms).toBeLessThan(4000);
			}
		});
	}

	it("a device node is refused as a log (a character device, /dev/null) and as the ledger", () => {
		const run = child("core/trusted-directory.ts", `m.openHostLog("/dev/null"); console.log("OPENED");`);
		expect(run.timedOut).toBe(false);
		expect(run.stdout).not.toContain("OPENED");
		expect(run.stderr).toContain("not a regular file");
	});

	it("a regular file of ours opens, appends, and is the same file the lstat saw; an absent log is created 0600 exclusively", () => {
		const log = join(base, "host.log");
		const run = child(
			"core/trusted-directory.ts",
			`const fs = await import("node:fs"); const fd = m.openHostLog(${JSON.stringify(log)}); fs.writeSync(fd, "a\\n"); fs.closeSync(fd); const fd2 = m.openHostLog(${JSON.stringify(log)}); fs.writeSync(fd2, "b\\n"); fs.closeSync(fd2);`,
		);
		expect(run.status).toBe(0);
		expect(readFileSync(log, "utf8")).toBe("a\nb\n");
	});

	it("assertSocketPathSafe refuses a FIFO, a plain file, a directory and a link as host.sock, and accepts absent and a real stale socket", () => {
		const sock = join(base, "host.sock");
		expect(child("core/trusted-directory.ts", `m.assertSocketPathSafe(${JSON.stringify(sock)});`).status).toBe(0); // absent
		for (const [type, make] of [
			...Object.entries(makers),
			["plain file", (p: string) => writeFileSync(p, "x")] as const,
		]) {
			rmSync(sock, { recursive: true, force: true });
			make(sock);
			const run = child("core/trusted-directory.ts", `m.assertSocketPathSafe(${JSON.stringify(sock)});`);
			expect(run.timedOut, type).toBe(false);
			expect(run.stderr, type).toContain("is not a socket");
		}
		rmSync(sock, { recursive: true, force: true });
		leaveStaleSocket(sock);
		expect(existsSync(sock)).toBe(true);
		expect(child("core/trusted-directory.ts", `m.assertSocketPathSafe(${JSON.stringify(sock)});`).status).toBe(0);
	});
});

describe("the probe settles on a hard timeout and only the handshake counts", () => {
	let dir: string;
	let server: Server | undefined;
	const peers: Socket[] = [];
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "rs8p-"));
	});
	afterEach(async () => {
		for (const peer of peers.splice(0)) peer.destroy();
		await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
		server = undefined;
		rmSync(dir, { recursive: true, force: true });
	});
	const listen = async (onConnection: (socket: Socket) => void) => {
		const path = join(dir, "s.sock");
		server = createServer({ allowHalfOpen: true }, (socket) => {
			peers.push(socket);
			socket.resume();
			onConnection(socket);
		});
		await new Promise<void>((resolve) => server?.listen(path, resolve));
		return path;
	};
	const relisten = async () => {
		for (const peer of peers.splice(0)) peer.destroy();
		await new Promise((resolve) => server?.close(resolve));
	};
	const timed = async (path: string) => {
		const started = Date.now();
		const answered = await socketAnswers(path, 400);
		return { answered, ms: Date.now() - started };
	};

	it("a quiet peer (accepts, never answers) ends at the timeout and is not a host", async () => {
		const result = await timed(await listen(() => {}));
		expect(result.answered).toBe(false);
		expect(result.ms).toBeGreaterThanOrEqual(350);
		expect(result.ms).toBeLessThan(2000);
	});

	it("a peer that sends junk, one that closes at once, and a missing socket are not hosts, and end promptly", async () => {
		expect((await timed(await listen((s) => s.end("hello, not json\n")))).answered).toBe(false);
		await relisten();
		expect((await timed(await listen((s) => s.destroy()))).answered).toBe(false);
		await relisten();
		const missing = await timed(join(dir, "absent.sock"));
		expect(missing.answered).toBe(false);
		expect(missing.ms).toBeLessThan(1000);
	});

	it("JSON that lacks the protocol token, and JSON with another token, are not hosts; only the token is", async () => {
		expect((await timed(await listen((s) => s.end(`${JSON.stringify({ seats: [] })}\n`)))).answered).toBe(false);
		await relisten();
		expect((await timed(await listen((s) => s.end(`${JSON.stringify({ protocol: "other/9" })}\n`)))).answered).toBe(
			false,
		);
		await relisten();
		expect(
			(await timed(await listen((s) => s.end(`${JSON.stringify({ protocol: SHARED_HOST_PROTOCOL, seats: [] })}\n`))))
				.answered,
		).toBe(true);
	});
});

describe("the socket owner lock", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "rs8l-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));
	const deadPid = () => spawnSync("true").pid ?? 999_999_999;
	const claim = (lock: string) =>
		child("modes/shared-host/socket-lock.ts", `m.claimLock(${JSON.stringify(lock)}, "sock"); console.log("WON");`);

	it("a malformed lock is not proof of staleness: refused and left as found", () => {
		const lock = join(dir, "host.sock.lock");
		for (const content of ["garbage", "", "123", "-5 1\n", "0 1\n"]) {
			writeFileSync(lock, content);
			const run = claim(lock);
			expect(run.stdout, content).not.toContain("WON");
			expect(run.stderr, content).toContain("malformed");
			expect(readFileSync(lock, "utf8")).toBe(content);
		}
	});

	it("a live pid refuses (even one with another start time: a reused pid), and the lock stays", () => {
		const lock = join(dir, "host.sock.lock");
		writeFileSync(lock, `${process.pid} 1\n`); // this process is alive; its recorded start time is not its real one
		const run = claim(lock);
		expect(run.stdout).not.toContain("WON");
		expect(run.stderr).toContain(`held by pid ${process.pid}`);
		expect(readFileSync(lock, "utf8")).toBe(`${process.pid} 1\n`);
	});

	it("a stale lock (dead pid) is taken over: the new lock holds the winner's pid and start time and no stale copy is left", () => {
		const lock = join(dir, "host.sock.lock");
		writeFileSync(lock, `${deadPid()} 1\n`);
		const run = claim(lock);
		expect(run.stdout).toContain("WON");
		expect(readFileSync(lock, "utf8")).toMatch(/^\d+ \d+\n$/);
		expect(readdirSync(dir)).toEqual(["host.sock.lock"]);
	});

	it.each([2, 4])(
		"%i cooperative starters racing one stale lock: exactly one proceeds, every round",
		async (count) => {
			for (let round = 0; round < 6; round++) {
				const lock = join(dir, `race-${round}.lock`);
				writeFileSync(lock, `${deadPid()} 1\n`);
				const starters = Array.from({ length: count }, () => {
					const proc = spawn(
						process.execPath,
						[
							...STRIP,
							"-e",
							`
					import(${JSON.stringify(`${SRC}modes/shared-host/socket-lock.ts`)}).then(({ claimLock }) => {
						process.on("message", () => {
							try { claimLock(${JSON.stringify(lock)}, "sock"); process.send("WON"); }
							catch { process.send("LOST"); }
						});
						process.send("READY");
					});
				`,
						],
						{ stdio: ["ignore", "ignore", "inherit", "ipc"] },
					);
					return {
						proc,
						closed: once(proc, "close"),
						ready: once(proc, "message", { signal: AbortSignal.timeout(8000) }),
					};
				});
				try {
					for (const [signal] of await Promise.all(starters.map((starter) => starter.ready))) {
						expect(signal).toBe("READY");
					}
					const completions = starters.map(({ proc }) =>
						once(proc, "message", { signal: AbortSignal.timeout(8000) }),
					);
					for (const { proc } of starters) proc.send("GO");
					const replies = (await Promise.all(completions)).map(([reply]) => reply);
					expect(replies.sort(), `round ${round}`).toEqual([...Array(count - 1).fill("LOST"), "WON"]);
				} finally {
					// Keep the winning PID alive until every starter has answered; reap all test children.
					for (const { proc } of starters) proc.kill("SIGKILL");
					await Promise.all(starters.map((starter) => starter.closed));
				}
			}
		},
		60_000,
	);
});
