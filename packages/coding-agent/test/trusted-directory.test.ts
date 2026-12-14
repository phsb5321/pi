/**
 * RS6-A item 3 and RS7-A item 2: the shared host's directory is validated BEFORE anything is probed, created, chmod'ed or removed. A custom
 * path is never created; it must exist, be canonical, be ours with mode 0700, and sit under ancestors that are real directories owned by us
 * or root and not group- or world-writable. There is NO sticky exception: an ordinary /tmp (mode 1777) is refused. The socket path, the log
 * and the grants directory are checked without following a leftover link.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SharedSessionHost } from "../src/core/shared-session-host.ts";
import {
	assertSocketPathSafe,
	assertTrustedDirectory,
	defaultStateHome,
	openHostLog,
	prepareHostDirectory,
	prepareScratchParent,
} from "../src/core/trusted-directory.ts";
import { startPilotHost } from "../src/modes/shared-host/pilot-host.ts";
import { SharedSocketServer } from "../src/modes/shared-host/socket-server.ts";
import { makeTrustedRoot, trustedStateHome } from "./fixtures/trusted-root.ts";

describe("trusted host directory", () => {
	// a base whose ancestors are trusted: /dev/shm and a plain /tmp are refused by the product itself, and a CI test user's runtime dir is often one of them
	let base: string;
	beforeEach(() => {
		base = makeTrustedRoot("rs6-trusted-dir-");
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));
	const mode = (path: string) => statSync(path).mode & 0o777;

	it("accepts an existing canonical 0700 directory of ours and changes nothing", () => {
		const dir = join(base, "host");
		mkdirSync(dir, { mode: 0o700 });
		expect(prepareHostDirectory(dir, undefined, "pi-shared-host")).toBe(dir);
		expect(readdirSync(dir)).toEqual([]);
	});

	it("refuses a custom directory that does not exist, and creates nothing (no recursive create)", () => {
		const missing = join(base, "a", "b", "host");
		expect(() => prepareHostDirectory(missing, undefined, "pi-shared-host")).toThrow("not usable");
		expect(existsSync(join(base, "a"))).toBe(false);
	});

	it("refuses a symlink as the directory, and a link in an ancestor, leaving the target untouched", () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o755 });
		chmodSync(real, 0o755);
		symlinkSync(real, join(base, "link"));
		expect(() => prepareHostDirectory(join(base, "link"), undefined, "pi-shared-host")).toThrow();
		mkdirSync(join(real, "host"), { mode: 0o700 });
		expect(() => prepareHostDirectory(join(base, "link", "host"), undefined, "pi-shared-host")).toThrow("link");
		expect(mode(real)).toBe(0o755); // not chmod'ed
		expect(mode(join(real, "host"))).toBe(0o700);
	});

	it("refuses a group-writable or world-writable ancestor, and a directory that is not 0700 (and does not chmod it)", () => {
		const parent = join(base, "open");
		mkdirSync(parent, { mode: 0o700 });
		const dir = join(parent, "host");
		mkdirSync(dir, { mode: 0o700 });
		chmodSync(parent, 0o770);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(parent, 0o702);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(parent, 0o700);
		chmodSync(dir, 0o755);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("not mode 0700");
		expect(mode(dir)).toBe(0o755); // the old code chmod'ed it to 0700; now it is refused as found
	});

	it("refuses a directory or ancestor owned by someone else", () => {
		expect(() => assertTrustedDirectory("/usr", "shared host directory")).toThrow("not owned by the host user");
		expect(() => assertTrustedDirectory("/proc/1/../1", "shared host directory")).toThrow("normalized");
	});

	it("refuses a path that is not absolute and normalized", () => {
		expect(() => prepareHostDirectory("relative/host", undefined, "pi-shared-host")).toThrow("absolute");
		expect(() => prepareHostDirectory(`${base}/x/../host`, undefined, "pi-shared-host")).toThrow("normalized");
	});

	it("creates the DEFAULT directory only under a trusted runtime dir, non-recursively, mode 0700", () => {
		const runtime = join(base, "run");
		mkdirSync(runtime, { mode: 0o700 });
		const dir = prepareHostDirectory(undefined, runtime, "pi-shared-host");
		expect(dir).toBe(join(runtime, "pi-shared-host"));
		expect(mode(dir)).toBe(0o700);
		expect(prepareHostDirectory(undefined, runtime, "pi-shared-host")).toBe(dir); // second start: validated, not recreated
		expect(() => prepareHostDirectory(undefined, join(base, "missing", "run"), "pi-shared-host")).toThrow(
			"not usable",
		);
		expect(existsSync(join(base, "missing"))).toBe(false);
		chmodSync(runtime, 0o777);
		expect(() => prepareHostDirectory(undefined, runtime, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(runtime, 0o700);
		rmSync(dir, { recursive: true });
		chmodSync(runtime, 0o775);
		expect(() => prepareHostDirectory(undefined, runtime, "pi-shared-host")).toThrow();
		expect(existsSync(dir)).toBe(false); // nothing was created under the refused runtime dir
	});

	it("refuses an ordinary sticky world-writable ancestor (mode 1777, like /tmp): there is no sticky exception", () => {
		const parent = join(base, "sticky");
		mkdirSync(parent, { mode: 0o700 });
		const dir = join(parent, "host");
		mkdirSync(dir, { mode: 0o700 });
		chmodSync(parent, 0o1777);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(parent, 0o1702); // even a sticky bit with only other-write
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(parent, 0o700);
		expect(prepareHostDirectory(dir, undefined, "pi-shared-host")).toBe(dir);
	});

	it("assertSocketPathSafe: absent and a real socket of ours are fine; a plain file, a link and a directory are refused", () => {
		const sock = join(base, "host.sock");
		expect(() => assertSocketPathSafe(sock)).not.toThrow();
		writeFileSync(sock, "stale");
		expect(() => assertSocketPathSafe(sock)).toThrow("is not a socket"); // RS8-A: a plain file is no longer a tolerated leftover
		rmSync(sock);
		symlinkSync(join(base, "elsewhere.sock"), sock);
		expect(() => assertSocketPathSafe(sock)).toThrow("is not a socket");
		rmSync(sock);
		mkdirSync(sock);
		expect(() => assertSocketPathSafe(sock)).toThrow("is not a socket");
		rmSync(sock, { recursive: true });
		spawnSync("python3", ["-c", "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", sock]);
		expect(() => assertSocketPathSafe(sock)).not.toThrow();
	});

	it("openHostLog: creates 0600, appends, and refuses a leaf link, a hard link and a directory without touching the target", () => {
		const log = join(base, "host.log");
		const fd = openHostLog(log);
		writeSync(fd, "one\n");
		closeSync(fd);
		const again = openHostLog(log);
		writeSync(again, "two\n");
		closeSync(again);
		expect(readFileSync(log, "utf8")).toBe("one\ntwo\n");
		expect(mode(log)).toBe(0o600);
		const victim = join(base, "victim.txt");
		writeFileSync(victim, "untouched");
		const link = join(base, "link.log");
		symlinkSync(victim, link);
		expect(() => openHostLog(link)).toThrow();
		const hard = join(base, "hard.log");
		linkSync(victim, hard);
		expect(() => openHostLog(hard)).toThrow("one link");
		mkdirSync(join(base, "dir.log"));
		expect(() => openHostLog(join(base, "dir.log"))).toThrow();
		expect(readFileSync(victim, "utf8")).toBe("untouched");
	});

	describe("SharedSocketServer.listen creates and changes nothing through a leftover link", () => {
		const options = (dir: string) => ({
			host: new SharedSessionHost(),
			socketPath: join(dir, "host.sock"),
			grantDir: join(dir, "grants"),
		});

		it("a grants link is refused: its target keeps its mode and content, nothing is created", async () => {
			const dir = join(base, "host");
			mkdirSync(dir, { mode: 0o700 });
			const target = join(base, "target");
			mkdirSync(target, { mode: 0o755 });
			chmodSync(target, 0o755);
			symlinkSync(target, join(dir, "grants"));
			await expect(SharedSocketServer.listen(options(dir))).rejects.toThrow("not a plain directory");
			expect(mode(target)).toBe(0o755);
			expect(readdirSync(target)).toEqual([]);
			expect(readdirSync(dir)).toEqual(["grants"]); // no lock, no socket
		});

		it("a grants directory that is not 0700 is refused and NOT chmod'ed; a missing parent is not created", async () => {
			const dir = join(base, "host");
			mkdirSync(dir, { mode: 0o700 });
			mkdirSync(join(dir, "grants"), { mode: 0o755 });
			chmodSync(join(dir, "grants"), 0o755);
			await expect(SharedSocketServer.listen(options(dir))).rejects.toThrow("not mode 0700");
			expect(mode(join(dir, "grants"))).toBe(0o755);
			await expect(SharedSocketServer.listen(options(join(base, "absent", "deeper")))).rejects.toThrow();
			expect(existsSync(join(base, "absent"))).toBe(false);
		});

		it("a host.sock link is refused before the lock, the grants directory or any removal", async () => {
			const dir = join(base, "host");
			mkdirSync(dir, { mode: 0o700 });
			const target = join(base, "other.sock");
			writeFileSync(target, "not ours to remove");
			symlinkSync(target, join(dir, "host.sock"));
			await expect(SharedSocketServer.listen(options(dir))).rejects.toThrow("is not a socket");
			expect(lstatSync(join(dir, "host.sock")).isSymbolicLink()).toBe(true);
			expect(readFileSync(target, "utf8")).toBe("not ours to remove");
			expect(readdirSync(dir)).toEqual(["host.sock"]); // no grants directory, no lock file
		});

		it("an absent grants directory is created one level deep, 0700, and the server listens", async () => {
			const dir = join(base, "host");
			mkdirSync(dir, { mode: 0o700 });
			const server = await SharedSocketServer.listen(options(dir));
			try {
				expect(mode(join(dir, "grants"))).toBe(0o700);
			} finally {
				await server.close();
			}
		});
	});

	describe("the scratch parent is disk-backed (RS7-A follow-up)", () => {
		it("defaultStateHome follows XDG_STATE_HOME, else HOME/.local/state, and never XDG_RUNTIME_DIR", () => {
			const runtime = "/run/user/1000";
			expect(defaultStateHome({ XDG_RUNTIME_DIR: runtime, HOME: "/home/u" })).toBe("/home/u/.local/state");
			expect(defaultStateHome({ XDG_RUNTIME_DIR: runtime, HOME: "/home/u", XDG_STATE_HOME: "/data/state" })).toBe(
				"/data/state",
			);
			expect(defaultStateHome({ XDG_RUNTIME_DIR: runtime })).toBeUndefined();
		});

		it("the default parent is <state home>/pi-shared-host/scratch, created one level deep under a validated state home, on a filesystem that is not tmpfs", () => {
			const home = trustedStateHome();
			if (home === undefined) throw new Error("this host has no trusted state home for the test");
			const state = mkdtempSync(join(home, "rs7-state-")); // the real, disk-backed state home of this user, created when missing
			try {
				chmodSync(state, 0o700);
				const env = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_STATE_HOME: state };
				const parent = prepareScratchParent(undefined, env);
				expect(parent).toBe(join(state, "pi-shared-host", "scratch"));
				expect(env.XDG_RUNTIME_DIR === undefined || !parent.startsWith(env.XDG_RUNTIME_DIR)).toBe(true);
				expect(mode(join(state, "pi-shared-host"))).toBe(0o700);
				expect(existsSync(parent)).toBe(false); // the host creates this one level, lstat-validated
				expect(execFileSync("stat", ["-f", "-c", "%T", state], { encoding: "utf8" }).trim()).not.toBe("tmpfs");
			} finally {
				rmSync(state, { recursive: true, force: true });
			}
		});

		it("a missing state home is refused and nothing is created; a state home under a runtime tmpfs path is a caller's choice, not the default", () => {
			const missing = join(base, "no", "state");
			expect(() => prepareScratchParent(undefined, { XDG_STATE_HOME: missing })).toThrow("not usable");
			expect(existsSync(join(base, "no"))).toBe(false);
			expect(() => prepareScratchParent(undefined, {})).toThrow("needs an explicit directory");
		});

		it("a custom parent still validates: it must exist, be 0700 and ours, under trusted ancestors", () => {
			const dir = join(base, "scratch-custom");
			mkdirSync(dir, { mode: 0o700 });
			expect(prepareScratchParent(dir, {})).toBe(dir);
			chmodSync(dir, 0o755);
			expect(() => prepareScratchParent(dir, {})).toThrow("not mode 0700");
			expect(() => prepareScratchParent(join(base, "absent"), {})).toThrow("not usable");
			expect(existsSync(join(base, "absent"))).toBe(false);
		});
	});

	it("startPilotHost fails closed before it creates, chmods or removes anything", async () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o755 });
		chmodSync(real, 0o755);
		symlinkSync(real, join(base, "link"));
		const resolveSeatBinding = () => {
			throw new Error("not reached");
		};
		await expect(startPilotHost({ socketDir: join(base, "link"), resolveSeatBinding } as never)).rejects.toThrow();
		await expect(startPilotHost({ socketDir: join(base, "absent"), resolveSeatBinding } as never)).rejects.toThrow(
			"not usable",
		);
		expect(existsSync(join(base, "absent"))).toBe(false);
		expect(mode(real)).toBe(0o755);
		expect(readdirSync(real)).toEqual([]);
	});
});
