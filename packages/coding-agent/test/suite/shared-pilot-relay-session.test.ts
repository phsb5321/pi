import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	entryIds,
	makeRoot,
	makeSeat,
	Pane,
	pi,
	readEntries,
	relayArgs,
	type Seat,
	startHost,
	waitUntil,
} from "./fixtures/shared-pilot-fixture.ts";

// A host start and a prompt round through real processes take longer than the default 30 s.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

describe("shared pilot relay session: a seat attached through the flag", () => {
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

	function pane(socketPath: string, seat: Seat, file: string, model = "faux/echo"): Pane {
		const opened = new Pane(relayArgs(socketPath, file, model), seat.env({}), { cwd: seat.cwd });
		cleanups.push(() => opened.close());
		return opened;
	}

	async function onDisk(file: string, text: string): Promise<void> {
		await waitUntil(() => existsSync(file) && readFileSync(file, "utf8").includes(text), `"${text}" on disk`);
	}

	it("keeps the exact file and its ids across a prompt and a host restart", async () => {
		const seat = scratch();
		const file = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl");
		expect(existsSync(file)).toBe(false);

		const first = await start(seat);
		const paneA = pane(first.socketPath, seat, file);
		await waitUntil(async () => (await first.status()).seats.length === 1, "one seated session");
		const sessionId = (await first.status()).seats[0].sessionId;
		await paneA.waitFor(`shared session ${sessionId}`);
		await paneA.type("hello one");
		await paneA.waitFor("echo: hello one");
		await onDisk(file, "hello one");

		const entries = readEntries(file);
		expect(entries[0]).toMatchObject({ type: "session", id: sessionId, cwd: seat.cwd });
		const ids = entryIds(file);
		expect(new Set(ids).size).toBe(ids.length);
		expect(readdirSync(seat.sessionDir)).toEqual([basename(file)]);
		expect((await first.status()).seats[0]).toMatchObject({
			sessionId,
			sessionFile: file,
			cwd: seat.cwd,
			attached: true,
		});

		paneA.close();
		await first.stop();
		const untouched = statSync(file, { bigint: true });

		// A new host on the same directory opens the same file: same id, same entries, nothing rewritten.
		const second = await start(seat);
		const paneB = pane(second.socketPath, seat, file);
		await paneB.waitFor("hello one");
		expect(entryIds(file)).toEqual(ids);
		expect(statSync(file, { bigint: true }).mtimeNs).toBe(untouched.mtimeNs);
		await paneB.type("hello two");
		await paneB.waitFor("echo: hello two");
		await onDisk(file, "hello two");

		const after = entryIds(file);
		expect(after.slice(0, ids.length)).toEqual(ids);
		expect(new Set(after).size).toBe(after.length);
		expect(readEntries(file)[0]).toMatchObject({ type: "session", id: sessionId });
		expect(readdirSync(seat.sessionDir)).toEqual([basename(file)]);
		expect((await second.status()).seats[0].sessionId).toBe(sessionId);
	});

	it("refuses every file outside the seat session directory and leaves each one untouched", async () => {
		const seat = scratch();
		const outside = join(seat.sessionDir, "..", "..", "outside");
		mkdirSync(outside);
		const victim = join(outside, "victim.jsonl");
		writeFileSync(victim, '{"keep":true}\n');
		symlinkSync(victim, join(seat.sessionDir, "link.jsonl"));
		symlinkSync(outside, join(seat.sessionDir, "escape"));
		const host = await start(seat);
		const before = statSync(victim, { bigint: true });

		const attempts = [
			victim,
			join(seat.sessionDir, "link.jsonl"),
			join(seat.sessionDir, "escape", "new.jsonl"),
			join(outside, "missing.jsonl"),
			"relative.jsonl",
			join(seat.sessionDir, ".hidden.jsonl"),
			seat.sessionDir,
		];
		for (const file of attempts) {
			const run = pi(relayArgs(host.socketPath, file), seat.env({}), seat.cwd);
			expect(run.code, `${file}: ${run.stderr}`).toBe(77);
			expect(run.stderr).toContain("refused");
		}

		const after = statSync(victim, { bigint: true });
		expect([after.ino, after.mtimeNs, after.size]).toEqual([before.ino, before.mtimeNs, before.size]);
		expect(readFileSync(victim, "utf8")).toBe('{"keep":true}\n');
		expect(existsSync(join(outside, "missing.jsonl"))).toBe(false);
		expect(existsSync(join(seat.sessionDir, "escape", "new.jsonl"))).toBe(false);
		expect(readdirSync(seat.sessionDir).sort()).toEqual(["escape", "link.jsonl"]);
		expect((await host.status()).seats).toEqual([]);
	});

	it("seats two files of one directory side by side and keeps their sessions apart", async () => {
		const seat = scratch();
		const fileA = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl");
		const fileB = join(seat.sessionDir, "2026-12-05T00-00-00-000Z_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl");
		const host = await start(seat);
		const paneA = pane(host.socketPath, seat, fileA);
		const paneB = pane(host.socketPath, seat, fileB);
		await paneA.waitFor("shared session");
		await paneB.waitFor("shared session");
		const seats = (await host.status()).seats;
		expect(seats).toHaveLength(2);
		expect(new Set(seats.map((entry) => entry.sessionId)).size).toBe(2);
		const idA = seats.find((entry) => entry.sessionFile === fileA)?.sessionId;

		await paneA.type("for a");
		await paneA.waitFor("echo: for a");
		await paneB.type("for b");
		await paneB.waitFor("echo: for b");
		expect(paneA.text()).not.toContain("for b");
		expect(paneB.text()).not.toContain("for a");
		await onDisk(fileA, "for a");
		await onDisk(fileB, "for b");
		expect(readEntries(fileA)[0]).toMatchObject({ type: "session", id: idA });
		expect(entryIds(fileB)).not.toContain(idA);
		expect(readdirSync(seat.sessionDir).sort()).toEqual([basename(fileA), basename(fileB)]);
	});
});
