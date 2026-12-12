/** One host, two sessions in two directories: they share one evaluation of an extension module. */
import { expect, it } from "vitest";
import { openProbePanes, readProbeRows, waitUntil } from "./fixtures/shared-pilot-fixture.ts";

it(
	"evaluates an extension module once for sessions in different directories",
	{ timeout: 120_000 },
	async ({ onTestFinished }) => {
		const { receiptPath, paneA, paneB } = await openProbePanes(
			onTestFinished,
			"module-eval-probe.ts",
			"RAM29_MODULE_RECEIPT",
		);
		const rows = (kind: string) => readProbeRows(receiptPath).filter((row) => row[0] === kind);
		await waitUntil(() => rows("startup").length === 2, "two session starts");
		// Each session has its own factory call, seat and directory; the module behind them is one.
		expect(rows("startup").map((row) => row[1])).toEqual(["a", "b"]);
		expect(new Set(rows("startup").map((row) => row[2])).size).toBe(2);
		expect(rows("module")).toHaveLength(1);

		// A reload reads the extension again for the session that asked; the other keeps its own.
		await paneA.type("/reload");
		await waitUntil(() => rows("reload").length === 1, "A's reload");
		expect(rows("reload").map((row) => row[1])).toEqual(["a"]);
		expect(rows("module")).toHaveLength(2);
		await paneB.type("after reload");
		await paneB.waitFor("echo: after reload");
		expect(rows("startup")).toHaveLength(2);
	},
);
