/** Two real panes: A replaces a compatibility transport and removes another without changing B. */
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { openProbePanes, readProbeRows, waitUntil } from "./fixtures/shared-pilot-fixture.ts";

interface Receipt {
	readonly reason: string;
	readonly seat: string;
	readonly apis: string[];
	readonly own: boolean;
}

function readReceipts(path: string): Receipt[] {
	return readProbeRows(path).map(([reason, seat, apis, own]) => {
		return { reason: reason.replace(/^event:/, ""), seat, apis: apis.split(","), own: own === "true" };
	});
}

it(
	"keeps both sessions working across one seat's real provider reload",
	{ timeout: 120_000 },
	async ({ onTestFinished }) => {
		const { receiptPath, host, paneA, paneB } = await openProbePanes(
			onTestFinished,
			"reload-probe.ts",
			"RAM29_RECEIPT",
		);

		// Both sessions work before the reload, and both saw the host's non-builtin api.
		await paneA.type("before a");
		await paneA.waitFor("echo: before a");
		await paneB.type("before b");
		await paneB.waitFor("echo: before b");
		const startup = readReceipts(receiptPath).filter((receipt) => receipt.reason === "startup");
		expect(startup).toHaveLength(2);
		await paneA.type("/reload");
		await waitUntil(() => readReceipts(receiptPath).some((r) => r.reason === "waiting"), "A blocked inside reload");
		try {
			await paneB.type("while a reloads");
			await paneB.waitFor("echo: while a reloads");
			expect(readReceipts(receiptPath).some((r) => r.reason === "reload")).toBe(false);
		} finally {
			writeFileSync(`${receiptPath}.release`, "");
		}
		await waitUntil(() => readReceipts(receiptPath).some((r) => r.reason === "reload"), "one real reload");

		// Session B's next turn works, and A's next turn works.
		await paneB.type("after b");
		await paneB.waitFor("echo: after b");
		await paneA.type("after a");
		await paneA.waitFor("echo: after a");

		expect(startup.map((r) => r.apis.filter((id) => id.startsWith("faux:")).length)).toEqual([1, 1]);
		const receipts = readReceipts(receiptPath);
		expect(receipts.filter((r) => r.reason === "reload").map((r) => r.seat)).toEqual(["a"]);
		for (const name of ["a", "b"]) {
			const original = startup.find((r) => r.seat === name);
			const final = receipts.filter((r) => r.reason === "turn" && r.seat === name).at(-1);
			expect(final?.own).toBe(true);
			expect(receipts.filter((r) => r.reason.startsWith("catalog:") && r.seat === name).at(-1)?.reason).toBe(
				name === "a" ? "catalog:probe:v2" : "catalog:probe:v1",
			);
			expect(final?.apis.filter((id) => id.startsWith("probe:"))).toEqual([
				"probe:common",
				name === "a" ? "probe:v2" : "probe:v1",
			]);
			const faux = original?.apis.filter((id) => id.startsWith("faux:"));
			expect(faux).toHaveLength(1);
			expect(final?.apis.filter((id) => id.startsWith("faux:"))).toEqual(faux);
		}
		expect(startup[0].apis.find((id) => id.startsWith("faux:"))).not.toEqual(
			startup[1].apis.find((id) => id.startsWith("faux:")),
		);
		// No provider error anywhere.
		expect(paneA.text()).not.toContain("No API provider registered");
		expect(paneB.text()).not.toContain("No API provider registered");
		expect((await host.status()).seats).toHaveLength(2);
	},
);
