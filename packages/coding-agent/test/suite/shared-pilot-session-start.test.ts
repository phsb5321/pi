/**
 * RAM-HOST-SESSION-START — the pilot host must emit `session_start` for every admitted session.
 *
 * `planPilotSession().create()` built the session with a `sessionStartEvent` but never called
 * `AgentSession.bindExtensions()`, which is the only place the startup event is emitted. With
 * `_extensionsBound` false, no extension in a hosted session ever saw `session_start`, and
 * `reload()` never restarted extensions.
 *
 * This test holds one host with two sessions in two cwds and two pane environments. Each session's
 * extension must observe exactly one `session_start`, with its own `ctx.cwd` and its own
 * `ctx.env.RAM29_SEAT`, before any prompt is typed, and a refused session must emit nothing.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	control,
	hostArgs,
	makeRoot,
	makeSeat,
	PACKAGE_ROOT,
	Pane,
	pi,
	relayArgs,
	running,
	type Seat,
	sessionFileFor,
	type Status,
	waitUntil,
} from "./fixtures/shared-pilot-fixture.ts";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

const PROBE = join(PACKAGE_ROOT, "test", "suite", "fixtures", "session-start-probe.ts");

interface Receipt {
	readonly reason: string;
	readonly cwd: string;
	readonly seat: string;
}

function readReceipts(path: string): Receipt[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [reason, cwd, seat] = line.split("\t");
			return { reason, cwd, seat };
		});
}

async function startProbeHost(seat: Seat, extraEnv: Record<string, string>) {
	const socketPath = join(seat.socketDir, "host.sock");
	const start = pi(
		hostArgs(seat, { faux: true, extensions: "launcher", extensionPaths: [PROBE] }),
		seat.env(extraEnv),
		seat.cwd,
	);
	if (start.code !== 0) throw new Error(`pi shared-host exited ${start.code}:\n${start.stdout}${start.stderr}`);
	const status = async () => JSON.parse(await control(socketPath, "status")) as Status;
	let owner: number | undefined;
	const pid = async () => {
		if (owner === undefined) owner = (await status()).pid;
		return owner;
	};
	return {
		socketPath,
		status,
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

describe("shared pilot session_start: each admitted session's extensions observe their own event", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	it("emits one session_start per admitted session with its own cwd and env, and none for a refusal", async () => {
		const root = makeRoot();
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const seat = makeSeat(root, "a");
		const cwdB = join(root, "b-cwd");
		mkdirSync(cwdB, { recursive: true });
		const receiptPath = join(root, "session-start.txt");
		const host = await startProbeHost(seat, { RAM29_SESSION_START_RECEIPT: receiptPath });
		cleanups.push(() => host.stop());

		const fileA = sessionFileFor(seat, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		const fileB = sessionFileFor(seat, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

		// Two sessions, two cwds, two pane environments, one host.
		const paneA = new Pane(relayArgs(host.socketPath, fileA), seat.env({ RAM29_SEAT: "a" }), { cwd: seat.cwd });
		cleanups.push(() => paneA.close());
		await paneA.waitFor("shared session");
		const paneB = new Pane(relayArgs(host.socketPath, fileB), seat.env({ RAM29_SEAT: "b" }), { cwd: cwdB });
		cleanups.push(() => paneB.close());
		await paneB.waitFor("shared session");

		// Before any prompt is typed, both sessions' extensions have seen their own event.
		await waitUntil(() => readReceipts(receiptPath).length === 2, "two session_start receipts at attach", 30_000);
		const receipts = readReceipts(receiptPath);
		expect(receipts).toHaveLength(2);
		expect(receipts.map((receipt) => receipt.reason)).toEqual(["startup", "startup"]);
		// Each session's extension saw its own cwd and its own pane environment; nothing crossed.
		expect(receipts.map((receipt) => ({ seat: receipt.seat, cwd: receipt.cwd }))).toEqual(
			expect.arrayContaining([
				{ seat: "a", cwd: realpathSync(seat.cwd) },
				{ seat: "b", cwd: realpathSync(cwdB) },
			]),
		);
		expect(new Set(receipts.map((receipt) => receipt.seat)).size).toBe(2);
		expect(new Set(receipts.map((receipt) => receipt.cwd)).size).toBe(2);

		// Both sessions still work, and a prompt emits no further session_start.
		await paneA.type("hello a");
		await paneA.waitFor("echo: hello a");
		await paneB.type("hello b");
		await paneB.waitFor("echo: hello b");
		expect(readReceipts(receiptPath)).toHaveLength(2);
		expect((await host.status()).seats).toHaveLength(2);

		// A refused session emits nothing: the file is outside the directory this host serves.
		const outside = join(root, "outside.jsonl");
		const paneC = new Pane(relayArgs(host.socketPath, outside), seat.env({ RAM29_SEAT: "c" }), { cwd: seat.cwd });
		cleanups.push(() => paneC.close());
		await waitUntil(
			() => paneC.text().includes("refused") || paneC.process.exitCode !== null,
			"the refused open to end",
			30_000,
		);
		expect(readReceipts(receiptPath)).toHaveLength(2);
		expect(readReceipts(receiptPath).some((receipt) => receipt.seat === "c")).toBe(false);
		expect((await host.status()).seats).toHaveLength(2);
	});
});
