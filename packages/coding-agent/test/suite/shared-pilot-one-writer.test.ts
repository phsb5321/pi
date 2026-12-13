import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	entryIds,
	hostArgs,
	makeRoot,
	makeSeat,
	Pane,
	pi,
	relayArgs,
	type Seat,
	startHost,
	waitUntil,
} from "./fixtures/shared-pilot-fixture.ts";

// A host start and a prompt round through real processes take longer than the default 30 s.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

describe("shared pilot one writer: one pane writes one session file", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function scratch(): Seat {
		const root = makeRoot();
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		return makeSeat(root, "a");
	}

	async function start(seat: Seat) {
		const host = await startHost(seat, { faux: true });
		cleanups.push(() => host.stop());
		return host;
	}

	function pane(socketPath: string, seat: Seat, file: string): Pane {
		const opened = new Pane(relayArgs(socketPath, file), seat.env({}), { cwd: seat.cwd });
		cleanups.push(() => opened.close());
		return opened;
	}

	async function settled(file: string, text: string): Promise<void> {
		await waitUntil(() => existsSync(file) && readFileSync(file, "utf8").includes(text), `"${text}" on disk`);
	}

	it("refuses a second pane while the first is attached, changes nothing, and the first pane keeps working", async () => {
		const seat = scratch();
		const file = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_22222222-2222-4222-8222-222222222222.jsonl");
		const host = await start(seat);
		const first = pane(host.socketPath, seat, file);
		await first.waitFor("shared session");
		await first.type("first question");
		await first.waitFor("echo: first question");
		await settled(file, "first question");
		const before = entryIds(file);

		const second = pane(host.socketPath, seat, file);
		expect(await second.exited).toBe(77);
		expect(second.text()).toContain("already has a writer");
		expect(second.text()).not.toContain("shared session");
		expect(entryIds(file)).toEqual(before);
		expect((await host.status()).seats).toHaveLength(1);

		await first.type("still mine");
		await first.waitFor("echo: still mine");
		await settled(file, "still mine");
		expect(entryIds(file).slice(0, before.length)).toEqual(before);
	});

	it("lets exactly one of two panes that race for a new file open it", async () => {
		const seat = scratch();
		const file = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_33333333-3333-4333-8333-333333333333.jsonl");
		const host = await start(seat);
		const a = pane(host.socketPath, seat, file);
		const b = pane(host.socketPath, seat, file);

		const loser = await Promise.race([
			a.exited.then((code) => ({ pane: a, code })),
			b.exited.then((code) => ({ pane: b, code })),
		]);
		expect(loser.code).toBe(77);
		const winner = loser.pane === a ? b : a;
		await winner.waitFor("shared session");
		expect(winner.process.exitCode).toBeNull();
		expect((await host.status()).seats).toHaveLength(1);
		await winner.type("won the race");
		await winner.waitFor("echo: won the race");
		expect(readdirSync(seat.sessionDir)).toEqual([basename(file)]);
	});

	it("reattaches instead of refusing once the first pane is gone, with the same session id", async () => {
		const seat = scratch();
		const file = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_44444444-4444-4444-8444-444444444444.jsonl");
		const host = await start(seat);
		const first = pane(host.socketPath, seat, file);
		await waitUntil(async () => (await host.status()).seats.length === 1, "the first seat");
		const sessionId = (await host.status()).seats[0].sessionId;
		await first.waitFor(`shared session ${sessionId}`);
		first.kill();
		expect(await first.exited).toBe(128 + 9);
		await waitUntil(async () => (await host.status()).seats[0]?.attached === false, "the host to detach");

		const second = pane(host.socketPath, seat, file);
		await second.waitFor(`shared session ${sessionId}`);
		expect((await host.status()).seats).toMatchObject([{ sessionId, attached: true }]);
	});

	it("a second pi shared-host on the same socket leaves the first host and its pane alone", async () => {
		const seat = scratch();
		const file = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_55555555-5555-4555-8555-555555555555.jsonl");
		const first = await start(seat);
		const paneA = pane(first.socketPath, seat, file);
		await paneA.waitFor("shared session");
		const owner = await first.pid();

		const again = pi(hostArgs(seat, { faux: true }), seat.env({}), seat.cwd);
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("already served");
		expect(await first.pid()).toBe(owner);
		expect((await first.status()).seats).toMatchObject([{ attached: true }]);
		await paneA.type("after the second start");
		await paneA.waitFor("echo: after the second start");
		expect(readdirSync(seat.socketDir).sort()).toEqual([
			"grants",
			"host.log",
			"host.sock",
			"host.sock.lock",
			"scratch",
		]);
	});
});
