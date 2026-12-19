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
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openProbePanes, Pane, readProbeRows, relayArgs, waitUntil } from "./fixtures/shared-pilot-fixture.ts";

interface Receipt {
	readonly reason: string;
	readonly cwd: string;
	readonly seat: string;
}

function readReceipts(path: string): Receipt[] {
	return readProbeRows(path).map(([reason, cwd, seat]) => {
		return { reason, cwd, seat };
	});
}

it(
	"emits session_start with the admitted seat env and cwd, never for a refusal",
	{ timeout: 120_000 },
	async ({ onTestFinished }) => {
		const { root, receiptPath, seat, cwdB, host, paneA, paneB } = await openProbePanes(
			onTestFinished,
			"session-start-probe.ts",
			"RAM29_SESSION_START_RECEIPT",
		);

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
		onTestFinished(() => paneC.close());
		await waitUntil(
			() => paneC.text().includes("refused") || paneC.process.exitCode !== null,
			"the refused open to end",
			30_000,
		);
		expect(readReceipts(receiptPath)).toHaveLength(2);
		expect(readReceipts(receiptPath).some((receipt) => receipt.seat === "c")).toBe(false);
		expect((await host.status()).seats).toHaveLength(2);
	},
);
