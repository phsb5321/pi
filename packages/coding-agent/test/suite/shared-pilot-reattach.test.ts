import { readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	entryIds,
	frame,
	makeRoot,
	makeSeat,
	openRequest,
	Pane,
	relayArgs,
	type Seat,
	startHost,
	waitUntil,
} from "./fixtures/shared-pilot-fixture.ts";

// A host start and a prompt round through real processes take longer than the default 30 s.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

describe("shared pilot reattach: detach and reattach lose no entry", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function scratch(): Seat {
		const root = makeRoot();
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		return makeSeat(root, "a");
	}

	it("keeps every entry across a relay kill, a turn with no pane, and a reattach", async () => {
		const seat = scratch();
		const file = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_66666666-6666-4666-8666-666666666666.jsonl");
		const host = await startHost(seat, { faux: true });
		cleanups.push(() => host.stop());
		const first = new Pane(relayArgs(host.socketPath, file), seat.env({}), { cwd: seat.cwd });
		cleanups.push(() => first.close());
		await first.waitFor("shared session");
		await first.type("before detach");
		await first.waitFor("echo: before detach");
		await waitUntil(() => readFileSync(file, "utf8").includes("before detach"), "the first turn on disk");
		const ids0 = entryIds(file);
		const sessionId = (await host.status()).seats[0].sessionId;

		// Detach: the relay is killed; the session stays in the host.
		first.kill();
		expect(await first.exited).toBe(128 + 9);
		await waitUntil(async () => (await host.status()).seats[0]?.attached === false, "the host to detach");
		expect(entryIds(file)).toEqual(ids0);

		// A turn while no pane is attached: this test acts as a second relay over the same protocol.
		const reply = await openRequest(host.socketPath, {
			sessionFile: file,
			cwd: seat.cwd,
			env: seat.env({}),
			model: "faux/echo",
		});
		expect(reply).toMatch(/^ok /);
		const token = readFileSync(reply.slice(3), "utf8");
		const socket = connect(host.socketPath);
		const painted: string[] = [];
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => painted.push(chunk));
		await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
		socket.write(`${token} 80 24\n`);
		await new Promise((resolve) => setTimeout(resolve, 300));
		socket.write(frame("d", "while detached\r"));
		await waitUntil(() => readFileSync(file, "utf8").includes("echo: while detached"), "the detached turn on disk");
		await waitUntil(() => painted.join("").includes("while detached"), "the detached turn on the second relay");
		socket.destroy();
		await waitUntil(async () => (await host.status()).seats[0]?.attached === false, "the host to detach again");
		const ids1 = entryIds(file);
		expect(ids1.slice(0, ids0.length)).toEqual(ids0);
		expect(ids1.length).toBeGreaterThan(ids0.length);

		// Reattach through the flag: the screen shows everything, also what it missed.
		const second = new Pane(relayArgs(host.socketPath, file), seat.env({}), { cwd: seat.cwd });
		cleanups.push(() => second.close());
		await second.waitFor("echo: while detached");
		const screen = second.text();
		for (const text of [`shared session ${sessionId}`, "before detach", "echo: before detach", "while detached"]) {
			expect(screen).toContain(text);
		}
		const ids2 = entryIds(file);
		expect(ids2.slice(0, ids1.length)).toEqual(ids1);
		expect(new Set(ids2).size).toBe(ids2.length);
		await second.type("after reattach");
		await second.waitFor("echo: after reattach");
		await waitUntil(() => readFileSync(file, "utf8").includes("echo: after reattach"), "the last turn on disk");
		const ids3 = entryIds(file);
		expect(ids3.slice(0, ids2.length)).toEqual(ids2);
		expect(new Set(ids3).size).toBe(ids3.length);
		expect((await host.status()).seats[0].sessionId).toBe(sessionId);
	});
});
