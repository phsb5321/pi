// vitest: isolated (reads process-wide PSS/Anon from smaps_rollup — concurrent files in a shared worker distort deltas)
/**
 * Memory regression budget for one agent session: idle at the prompt, and after a
 * fixed number of scripted turns.
 *
 * What it measures: this process's Pss and Anonymous from /proc/self/smaps_rollup,
 * median of five samples. Pss divides shared pages (node binary, libc) fairly across
 * processes, so it does not count the same page once per process.
 *
 * Why deltas: the absolute footprint depends on the test runner's already-loaded
 * modules. The delta from the pre-session baseline is what the session costs.
 *
 * Calibrated on Linux x86_64, node 22.23.5, 03/12/2026; see RAM108.md in the vault
 * for the runs, the spread and the derivation of the constants below.
 *
 * Run the file directly:
 *   node ../../node_modules/vitest/dist/cli.js --run test/suite/memory-budget.test.ts
 * Calibrate without asserting:
 *   PI_MEMORY_CALIBRATE=1 ... --run test/suite/memory-budget.test.ts
 */
import { appendFileSync, readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createHarness } from "./harness.ts";

/** Scripted turns after the first prompt. */
const TURNS = 4;
/** Response body length, fixed so the context growth is deterministic. */
const RESPONSE_CHARS = 480;
const PROMPT_TEXT = "Summarize the memory budget workload.";

/**
 * Budgets: median of six calibration runs plus 3x the run-to-run spread (max-min),
 * rounded up to a whole MiB. Measured medians were 8.22 MiB PSS at prompt, 8.44 MiB
 * after four turns (anon 8.15 / 8.37), spread 2.01 MiB, and 55 KiB PSS per turn.
 * PI_MEMORY_BUDGET_SCALE shrinks or grows every budget: 0.1 must fail, 2 must pass.
 */
const BUDGET = {
	pssAtPromptMib: 15,
	pssAfterTurnsMib: 15,
	perTurnPssKib: 128,
	anonAtPromptMib: 15,
	anonAfterTurnsMib: 15,
};

const CALIBRATE = process.env.PI_MEMORY_CALIBRATE === "1";
const SCALE = Number(process.env.PI_MEMORY_BUDGET_SCALE ?? "1");
const budget = (value: number): number => value * SCALE;

interface MemorySample {
	pssMib: number;
	anonMib: number;
	rssMib: number;
}

function sampleOnce(): MemorySample | undefined {
	let rollup: string;
	try {
		rollup = readFileSync("/proc/self/smaps_rollup", "utf8");
	} catch {
		return undefined;
	}
	const readKib = (key: string): number => {
		const match = new RegExp("^" + key + ":\\s+(\\d+) kB", "m").exec(rollup);
		return match ? Number(match[1]) : Number.NaN;
	};
	const pssKib = readKib("Pss");
	const anonKib = readKib("Anonymous");
	const rssKib = readKib("Rss");
	if (!Number.isFinite(pssKib) || !Number.isFinite(anonKib)) {
		return undefined;
	}
	return { pssMib: pssKib / 1024, anonMib: anonKib / 1024, rssMib: rssKib / 1024 };
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function round(value: number, digits = 2): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Five samples spaced 40 ms apart, so allocator noise does not pick the result. */
setFlagsFromString("--expose-gc");
const runGc = (globalThis as { gc?: () => void }).gc;

async function sampleSettled(): Promise<MemorySample> {
	if (runGc) runGc();
	await sleep(200);
	const samples: MemorySample[] = [];
	for (let i = 0; i < 5; i++) {
		const sample = sampleOnce();
		if (sample) {
			samples.push(sample);
		}
		await sleep(40);
	}
	if (samples.length === 0) {
		throw new Error("no memory samples");
	}
	return {
		pssMib: median(samples.map((sample) => sample.pssMib)),
		anonMib: median(samples.map((sample) => sample.anonMib)),
		rssMib: median(samples.map((sample) => sample.rssMib)),
	};
}

function scriptedResponse(index: number): string {
	const head = "Response " + index + ". ";
	const unit = "The quick brown fox jumps over the lazy dog. ";
	let body = head;
	while (body.length < RESPONSE_CHARS) {
		body += unit;
	}
	return body.slice(0, RESPONSE_CHARS);
}

const supported = process.platform === "linux" && sampleOnce() !== undefined;

describe.skipIf(!supported)("session memory budget", () => {
	it("stays inside the calibrated PSS and anon budget at prompt and after " + TURNS + " turns", async () => {
		const baseline = await sampleSettled();
		const harness = await createHarness();
		try {
			const steps = [];
			for (let i = 0; i <= TURNS; i++) {
				steps.push(fauxAssistantMessage(scriptedResponse(i)));
			}
			harness.setResponses(steps);

			await harness.session.prompt(PROMPT_TEXT);
			const atPrompt = await sampleSettled();

			for (let i = 0; i < TURNS; i++) {
				await harness.session.prompt(PROMPT_TEXT);
			}
			const afterTurns = await sampleSettled();

			const result = {
				turns: TURNS,
				baseline,
				atPrompt,
				afterTurns,
				deltaPssAtPromptMib: round(atPrompt.pssMib - baseline.pssMib),
				deltaPssAfterTurnsMib: round(afterTurns.pssMib - baseline.pssMib),
				deltaAnonAtPromptMib: round(atPrompt.anonMib - baseline.anonMib),
				deltaAnonAfterTurnsMib: round(afterTurns.anonMib - baseline.anonMib),
				perTurnPssKib: round(((afterTurns.pssMib - atPrompt.pssMib) * 1024) / TURNS, 1),
				growthPssMib: round(afterTurns.pssMib - atPrompt.pssMib),
				budget: BUDGET,
			};
			// One parseable line per run: the calibration runs read this.
			const line = "PI_MEMORY_METRICS " + JSON.stringify(result);
			console.log(line);
			const metricsFile = process.env.PI_MEMORY_METRICS_FILE;
			if (metricsFile) {
				appendFileSync(metricsFile, line + "\n");
			}

			if (CALIBRATE) {
				return;
			}

			expect(result.deltaPssAtPromptMib).toBeLessThanOrEqual(budget(BUDGET.pssAtPromptMib));
			expect(result.deltaPssAfterTurnsMib).toBeLessThanOrEqual(budget(BUDGET.pssAfterTurnsMib));
			expect(result.deltaAnonAtPromptMib).toBeLessThanOrEqual(budget(BUDGET.anonAtPromptMib));
			expect(result.deltaAnonAfterTurnsMib).toBeLessThanOrEqual(budget(BUDGET.anonAfterTurnsMib));
			expect(result.perTurnPssKib).toBeLessThanOrEqual(budget(BUDGET.perTurnPssKib));
		} finally {
			harness.cleanup();
		}
	}, 120_000);
});
