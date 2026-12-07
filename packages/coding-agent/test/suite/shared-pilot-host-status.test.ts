import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	hostArgs,
	makeRoot,
	makeSeat,
	pi,
	running,
	type Seat,
	startHost,
	TEST_AUTHORITY,
} from "./fixtures/shared-pilot-fixture.ts";

// A host start and a prompt round through real processes take longer than the default 30 s.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

describe("shared pilot host: pi shared-host", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function newSeat(): Seat {
		const root = makeRoot();
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		return makeSeat(root, "a");
	}

	/** The pid of a process that has already exited. */
	function deadPid(): number {
		return spawnSync("true").pid ?? 999_999_999;
	}

	it("starts the host, which answers a status call; a second start reports it served and replaces nothing", async () => {
		const seat = newSeat();
		const host = await startHost(seat, { faux: true });
		cleanups.push(() => host.stop());
		expect(host.start.stdout).toContain(`listening ${host.socketPath}`);
		const first = await host.status();
		expect(first.seats).toEqual([]);
		expect(first.extensions).toBe("builtin");
		expect(running(first.pid)).toBe(true);

		// Owner-only socket directory, grants, socket and lock; the lock names the live host.
		expect(statSync(seat.socketDir).mode & 0o777).toBe(0o700);
		expect(statSync(join(seat.socketDir, "grants")).mode & 0o777).toBe(0o700);
		expect(statSync(host.socketPath).mode & 0o777).toBe(0o600);
		expect(statSync(`${host.socketPath}.lock`).mode & 0o777).toBe(0o600);
		expect(readFileSync(`${host.socketPath}.lock`, "utf8")).toBe(String(first.pid));

		const again = pi(hostArgs(seat, { faux: true }), seat.env({}), seat.cwd);
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("already served");
		expect((await host.status()).pid).toBe(first.pid);

		await host.stop();
		expect(existsSync(host.socketPath)).toBe(false);
		expect(existsSync(`${host.socketPath}.lock`)).toBe(false);
	});

	it("prints usage and exits 64 without --sessions", async () => {
		const seat = newSeat();
		const run = pi(["shared-host", "--socket-dir", seat.socketDir], seat.env({}), seat.cwd);
		expect(run.code).toBe(64);
		expect(run.stderr).toContain("--sessions");
		expect(existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
	});

	it("refuses to start without an owner authority module", async () => {
		const seat = newSeat();
		const run = pi(
			["shared-host", "--sessions", seat.sessionDir, "--socket-dir", seat.socketDir, "--agent-dir", seat.agentDir],
			seat.env({}),
			seat.cwd,
		);
		expect(run.code).toBe(64);
		expect(run.stderr).toContain("--authority");
		expect(run.stderr).toContain("mints no provider admission");
		expect(existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
	});

	it("replaces the lock of a dead host and removes the socket it left", async () => {
		const seat = newSeat();
		// A host that was killed left its socket file and a lock that names a dead pid.
		writeFileSync(join(seat.socketDir, "host.sock"), "not a socket");
		writeFileSync(join(seat.socketDir, "host.sock.lock"), String(deadPid()));
		const host = await startHost(seat, { faux: true });
		cleanups.push(() => host.stop());
		expect(host.start.stdout).toContain("listening");
		const owner = await host.pid();
		expect(running(owner)).toBe(true);
		expect(readFileSync(join(seat.socketDir, "host.sock.lock"), "utf8")).toBe(String(owner));
	});

	it("refuses a socket path whose lock names a live host", async () => {
		const seat = newSeat();
		writeFileSync(join(seat.socketDir, "host.sock.lock"), String(process.pid));
		const run = pi(hostArgs(seat, { faux: true }), seat.env({}), seat.cwd);
		expect(run.code).toBe(70);
		expect(run.stderr).toContain("exited 1 before it listened");
		// The accepted PORT-HARDEN lock (F10) names the path and the pid that holds it.
		expect(readFileSync(join(seat.socketDir, "host.log"), "utf8")).toContain(`is held by pid ${process.pid}`);
		expect(existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
		// The lock of the live owner is untouched.
		expect(readFileSync(join(seat.socketDir, "host.sock.lock"), "utf8")).toBe(String(process.pid));
	});

	it("refuses an unknown extension set before it listens", async () => {
		const seat = newSeat();
		const run = pi(
			[
				"shared-host",
				"--sessions",
				seat.sessionDir,
				"--socket-dir",
				seat.socketDir,
				"--agent-dir",
				seat.agentDir,
				"--authority",
				TEST_AUTHORITY,
				"--extensions",
				"all",
			],
			seat.env({}),
			seat.cwd,
		);
		expect(run.code).toBe(70);
		expect(run.stderr).toContain("exited 64 before it listened");
		expect(existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
	});
});
