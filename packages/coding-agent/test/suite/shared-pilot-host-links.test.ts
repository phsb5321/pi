/**
 * RS7-A item 2 through the real `pi shared-host` command (the built bundle, real processes): a leftover link as host.sock, host.log or the
 * grants directory is refused and nothing is probed, appended to, created or changed through it. The host directory is validated BEFORE the
 * socket is probed, so a link that points at a live host's socket can no longer answer "already served".
 */
import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostArgs, makeRoot, makeSeat, pi, type Seat, startHost } from "./fixtures/shared-pilot-fixture.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

describe("pi shared-host: leftover links", () => {
	const stops: Array<() => unknown> = [];
	afterEach(async () => {
		for (const stop of stops.splice(0).reverse()) await stop();
	});
	/** A seat in a root of its own, or in one that another seat of the test already removes at the end. */
	function newSeat(name: string, shared?: string): { seat: Seat; root: string } {
		const root = shared ?? makeRoot();
		// Removing a shared root twice would take the socket away before the live host in it is stopped.
		if (shared === undefined) stops.push(() => fs.rmSync(root, { recursive: true, force: true }));
		return { seat: makeSeat(root, name), root };
	}

	it("a host.sock link to a LIVE host's socket is refused (exit 64), not reported as 'already served'", async () => {
		const first = newSeat("a");
		const live = await startHost(first.seat, { faux: true });
		stops.push(() => live.stop());
		const second = newSeat("b", first.root);
		fs.symlinkSync(live.socketPath, join(second.seat.socketDir, "host.sock"));
		const run = pi(hostArgs(second.seat, { faux: true }), second.seat.env({}), second.seat.cwd);
		expect(run.code).toBe(64);
		expect(run.stdout).not.toContain("already served");
		expect(run.stderr).toContain("is not a socket");
		expect(fs.lstatSync(join(second.seat.socketDir, "host.sock")).isSymbolicLink()).toBe(true); // left as found
		expect(fs.existsSync(join(second.seat.socketDir, "host.log"))).toBe(false); // no log opened, no host spawned
		expect((await live.status()).seats).toEqual([]); // the live host was not disturbed
	});

	it("a host.log link is refused (exit 64): the target is not appended to and no host is spawned", () => {
		const { seat, root } = newSeat("a");
		const victim = join(root, "victim.txt");
		fs.writeFileSync(victim, "untouched");
		fs.symlinkSync(victim, join(seat.socketDir, "host.log"));
		const run = pi(hostArgs(seat, { faux: true }), seat.env({}), seat.cwd);
		expect(run.code).toBe(64);
		expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
		expect(fs.existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
		expect(fs.readdirSync(seat.socketDir)).toEqual(["host.log"]);
	});

	it("a grants link makes the host refuse to start: its target keeps its mode and stays empty", () => {
		const { seat, root } = newSeat("a");
		const target = join(root, "grants-target");
		fs.mkdirSync(target, { mode: 0o755 });
		fs.chmodSync(target, 0o755);
		fs.symlinkSync(target, join(seat.socketDir, "grants"));
		const run = pi(hostArgs(seat, { faux: true }), seat.env({}), seat.cwd);
		expect(run.code).toBe(70); // the host exited before it listened
		expect(fs.statSync(target).mode & 0o777).toBe(0o755);
		expect(fs.readdirSync(target)).toEqual([]);
		expect(fs.readFileSync(join(seat.socketDir, "host.log"), "utf8")).toContain("not a plain directory");
		expect(fs.existsSync(join(seat.socketDir, "host.sock"))).toBe(false);
	});

	it("the scratch parent of a real host is under the state home of the host's HOME, not in the socket directory (this fixture's whole tree sits under the runtime dir, so the tmpfs property is the unit test's)", async () => {
		const { seat } = newSeat("a");
		const host = await startHost(seat, { faux: true });
		stops.push(() => host.stop());
		const scratch = join(seat.home, ".local", "state", "pi-shared-host", "scratch");
		expect(fs.statSync(scratch).mode & 0o777).toBe(0o700);
		expect(fs.readdirSync(seat.socketDir)).not.toContain("scratch");
	});
});
