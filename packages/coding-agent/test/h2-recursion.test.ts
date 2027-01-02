// vitest: isolated (module-level cache in judgeAfterSelection cache tests)
import { describe, expect, it, vi } from "vitest";
import {
	type HarnessAdapter,
	type HarnessTree,
	judgeAfterSelection,
	type MaterializeArgs,
	type MaterializeResult,
	ModeResult,
	type ProposeArgs,
	type RunView,
	runMode,
	runParallel,
	runSequential,
	type ScoreArgs,
	type SelectArgs,
} from "../src/extensions/harness2/recursion.ts";

// ─── fake adapter helpers ─────────────────────────────────────────────────────

const BASE_TREE: HarnessTree = { "AGENTS.md": "base instructions" };

interface FakeAdapterOptions {
	validateFn?: (tree: HarnessTree) => string[];
	materializeAndRunFn?: (args: MaterializeArgs) => Promise<MaterializeResult>;
	scoreFn?: (args: ScoreArgs) => Promise<Record<string, unknown> | null>;
}

function makeAdapter(opts: FakeAdapterOptions = {}): HarnessAdapter {
	return {
		baseTree: { ...BASE_TREE },
		validateTree: opts.validateFn ?? (() => []),
		materializeAndRun:
			opts.materializeAndRunFn ??
			(async (args) => ({
				runDir: `/fake/runs/${args.runId}`,
				ok: true,
				delivered: true,
				wallMs: 5,
				trajectory: "ok",
				deliverableText: args.tree["AGENTS.md"]?.includes("always-check") ? "checked" : "result",
			})),
		score: opts.scoreFn,
	};
}

const simplePropose = async (args: ProposeArgs): Promise<{ tree: HarnessTree; note?: string }> => ({
	tree: { "AGENTS.md": `proposal for ${args.stageLabel}` },
	note: `note:${args.stageLabel}`,
});

async function delayForLabel(label: string) {
	const ms = label === "inv1" ? 30 : 5;
	await new Promise<void>((r) => setTimeout(r, ms));
	return { wallMs: ms };
}

const simpleSelect = async (args: SelectArgs): Promise<{ choiceLabel: string; rationale: string }> => ({
	choiceLabel: args.candidates[0].label,
	rationale: "first",
});

// ─── ModeResult ───────────────────────────────────────────────────────────────

describe("ModeResult", () => {
	it("fellBack() returns fellBackLabels", () => {
		const mr = new ModeResult({
			mode: "agg",
			taskId: "t",
			stages: [],
			finalTree: {},
			selectedLabel: "base",
			ok: true,
			fellBackLabels: ["inv1", "agg1"],
			runViews: [],
		});
		expect(mr.fellBack()).toEqual(["inv1", "agg1"]);
	});

	it("toDict() returns expected shape", () => {
		const mr = new ModeResult({
			mode: "seq",
			taskId: "t1",
			stages: [],
			finalTree: { a: "b" },
			selectedLabel: "c1",
			ok: false,
			fellBackLabels: [],
			runViews: [],
		});
		const d = mr.toDict();
		expect(d.mode).toBe("seq");
		expect(d.taskId).toBe("t1");
		expect(d.finalTree).toEqual({ a: "b" });
		expect(d.ok).toBe(false);
	});

	it("toJSON() equals toDict()", () => {
		const mr = new ModeResult({
			mode: "agg",
			taskId: "x",
			stages: [],
			finalTree: {},
			selectedLabel: "base",
			ok: true,
			fellBackLabels: [],
			runViews: [],
		});
		expect(mr.toJSON()).toEqual(mr.toDict());
	});

	it("ok is false when constructed with ok=false", () => {
		const mr = new ModeResult({
			mode: "agg",
			taskId: "t",
			stages: [],
			finalTree: {},
			selectedLabel: "base",
			ok: false,
			fellBackLabels: [],
			runViews: [],
		});
		expect(mr.ok).toBe(false);
	});
});

// ─── runMode dispatch ─────────────────────────────────────────────────────────

describe("runMode dispatch", () => {
	it("throws on unknown mode string", async () => {
		await expect(
			runMode("parallel" as "agg", {
				taskId: "t",
				k: 1,
				adapter: makeAdapter(),
				propose: simplePropose,
				select: simpleSelect,
			}),
		).rejects.toThrow(/unknown mode/i);
	});

	it("throws on arbitrary bad mode string", async () => {
		await expect(
			runMode("xyz" as "agg", {
				taskId: "t",
				k: 1,
				adapter: makeAdapter(),
				propose: simplePropose,
				select: simpleSelect,
			}),
		).rejects.toThrow(/unknown mode/i);
	});

	it("dispatches agg to runParallel", async () => {
		const result = await runMode("agg", {
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: simpleSelect,
		});
		expect(result.mode).toBe("agg");
	});

	it("dispatches seq to runSequential", async () => {
		const result = await runMode("seq", {
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: simpleSelect,
		});
		expect(result.mode).toBe("seq");
	});
});

// ─── runParallel (agg mode) ───────────────────────────────────────────────────

describe("runParallel (agg mode)", () => {
	it("completes and returns mode=agg", async () => {
		const result = await runParallel({
			taskId: "task1",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: simpleSelect,
		});
		expect(result.mode).toBe("agg");
		expect(result.taskId).toBe("task1");
	});

	const parallelMetadataCases: Array<{
		name: string;
		k: number;
		check: (result: Awaited<ReturnType<typeof runParallel>>) => void;
	}> = [
		{ name: "ModeResult.ok true when selected candidate delivered", k: 1, check: (r) => expect(r.ok).toBe(true) },
		{
			name: "stages include propose and compose records",
			k: 1,
			check: (r) => {
				const names = r.stages.map((s) => s.name);
				expect(names).toContain("inv1");
				expect(names).toContain("dom1");
				expect(names).toContain("agg1");
			},
		},
		{
			name: "runViews includes base + propose + agg rollouts",
			k: 1,
			check: (r) => {
				const labels = r.runViews.map((rv) => rv.label);
				for (const expected of ["base", "inv1", "dom1", "agg1"]) expect(labels).toContain(expected);
			},
		},
		{
			name: "selectedLabel is a valid candidate",
			k: 1,
			check: (r) => expect(r.runViews.map((rv) => rv.label)).toContain(r.selectedLabel),
		},
		{
			name: "k=2 produces inv1, dom1, inv2, dom2, agg1, agg2 stages",
			k: 2,
			check: (r) => expect(r.stages.map((s) => s.name)).toEqual(["inv1", "dom1", "inv2", "dom2", "agg1", "agg2"]),
		},
	];
	for (const c of parallelMetadataCases) {
		it(c.name, async () => {
			const result = await runParallel({
				taskId: "t",
				k: c.k,
				adapter: makeAdapter(),
				propose: simplePropose,
				select: simpleSelect,
			});
			c.check(result);
		});
	}

	it("stages recorded in canonical order despite promise resolution delays", async () => {
		const stagesOrder: string[] = [];
		await runParallel({
			taskId: "t",
			k: 1,
			adapter: makeAdapter({
				materializeAndRunFn: async (args) => ({
					...(await delayForLabel(args.stageLabel)),
					runDir: `/r/${args.runId}`,
					ok: true,
					delivered: true,
					trajectory: "",
					deliverableText: "",
				}),
			}),
			propose: async (args) => {
				await delayForLabel(args.stageLabel);
				return { tree: { "AGENTS.md": args.stageLabel } };
			},
			select: simpleSelect,
			onStages: (stages) => {
				for (const s of stages) {
					stagesOrder.push(s.name);
				}
			},
		});
		// inv1 before dom1 regardless of which resolved faster
		expect(stagesOrder.indexOf("inv1")).toBeLessThan(stagesOrder.indexOf("dom1"));
	});

	it("k=2 produces inv1, dom1, inv2, dom2, agg1, agg2 stages", async () => {
		const result = await runParallel({
			taskId: "t",
			k: 2,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: simpleSelect,
		});
		const names = result.stages.map((s) => s.name);
		expect(names).toEqual(["inv1", "dom1", "inv2", "dom2", "agg1", "agg2"]);
	});
});

// ─── runSequential (seq mode) ─────────────────────────────────────────────────

describe("runSequential (seq mode)", () => {
	for (const c of [
		{ name: "completes and returns mode=seq", k: 1, stages: undefined, expectedMode: "seq" },
		{
			name: "stages for k=2 are inv1, dom1, c1, inv2, dom2, c2",
			k: 2,
			stages: ["inv1", "dom1", "c1", "inv2", "dom2", "c2"],
			expectedMode: undefined,
		},
	]) {
		it(c.name, async () => {
			const result = await runSequential({
				taskId: "t",
				k: c.k,
				adapter: makeAdapter(),
				propose: simplePropose,
				select: simpleSelect,
			});
			if (c.stages) expect(result.stages.map((s) => s.name)).toEqual(c.stages);
			if (c.expectedMode) expect(result.mode).toBe(c.expectedMode);
		});
	}

	it("stage 2 propose receives more observations than stage 1", async () => {
		const countByLabel: Record<string, number> = {};
		await runSequential({
			taskId: "t",
			k: 2,
			adapter: makeAdapter(),
			propose: async (args) => {
				countByLabel[args.stageLabel] = args.observations.length;
				return { tree: { "AGENTS.md": args.stageLabel } };
			},
			select: simpleSelect,
		});
		expect(countByLabel.inv2).toBeGreaterThan(countByLabel.inv1);
	});

	it("stage 2 propose observations contain stage-1 run labels", async () => {
		const observationLabels: Record<string, string[]> = {};
		await runSequential({
			taskId: "t",
			k: 2,
			adapter: makeAdapter(),
			propose: async (args) => {
				observationLabels[args.stageLabel] = args.observations.map((rv) => rv.label);
				return { tree: { "AGENTS.md": args.stageLabel } };
			},
			select: simpleSelect,
		});
		expect(observationLabels.inv2).toContain("inv1");
		expect(observationLabels.inv2).toContain("dom1");
	});

	it("finalTree is the selected stage's tree", async () => {
		const result = await runSequential({
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: async (_args) => ({ choiceLabel: "c1", rationale: "pick c1" }),
		});
		expect(result.selectedLabel).toBe("c1");
		expect(result.finalTree["AGENTS.md"]).toBe("proposal for compose");
	});
});

// ─── propose retry / fallback ─────────────────────────────────────────────────

describe("propose retry/fallback", () => {
	it("3 failing attempts → fellBack, fellBackLabels includes stage", async () => {
		const adapter = makeAdapter({ validateFn: () => ["missing AGENTS.md"] });
		const result = await runParallel({ taskId: "t", k: 1, adapter, propose: simplePropose, select: simpleSelect });
		expect(result.fellBackLabels).toContain("inv1");
		const inv1Stage = result.stages.find((s) => s.name === "inv1");
		expect(inv1Stage?.fellBack).toBe(true);
	});

	it("2 bad attempts then 3rd valid → fellBack: false", async () => {
		let inv1Calls = 0;
		const adapter = makeAdapter({
			validateFn: (tree) => {
				// Only inv1 is validated; count attempts via tree content
				if (tree["AGENTS.md"]?.includes("attempt-")) {
					const n = Number(tree["AGENTS.md"].replace("attempt-", ""));
					if (n < 3) {
						return ["missing marker"];
					}
				}
				return [];
			},
		});
		const result = await runParallel({
			taskId: "t",
			k: 1,
			adapter,
			propose: async (args) => {
				if (args.stageLabel === "inv1") {
					inv1Calls++;
					return { tree: { "AGENTS.md": `attempt-${inv1Calls}` } };
				}
				return simplePropose(args);
			},
			select: simpleSelect,
		});
		const inv1Stage = result.stages.find((s) => s.name === "inv1");
		expect(inv1Stage?.fellBack).toBe(false);
		expect(inv1Calls).toBe(3);
	});

	it("priorProblems passed verbatim on retries", async () => {
		const priorsReceived: Array<string[] | undefined> = [];
		const adapter = makeAdapter({ validateFn: () => ["must-have-marker"] });
		await runParallel({
			taskId: "t",
			k: 1,
			adapter,
			propose: async (args) => {
				if (args.stageLabel === "inv1") {
					priorsReceived.push(args.priorProblems ? [...args.priorProblems] : undefined);
				}
				return { tree: { "AGENTS.md": "no marker" } };
			},
			select: simpleSelect,
		});
		// 3 calls: attempt 1 no priors, attempts 2+3 carry prior errors
		expect(priorsReceived.length).toBe(3);
		expect(priorsReceived[0]).toBeUndefined();
		expect(priorsReceived[1]).toContain("must-have-marker");
		expect(priorsReceived[2]).toContain("must-have-marker");
	});

	it("propose throws → immediate fallback, stage fellBack=true", async () => {
		const result = await runParallel({
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: async (args) => {
				if (args.stageLabel === "inv1") {
					throw new Error("proposer crashed");
				}
				return simplePropose(args);
			},
			select: simpleSelect,
		});
		const inv1Stage = result.stages.find((s) => s.name === "inv1");
		expect(inv1Stage?.fellBack).toBe(true);
	});
});

// ─── answer-free firewall ─────────────────────────────────────────────────────

describe("answer-free firewall", () => {
	it("score spy called 0 times during runMode", async () => {
		const scoreSpy = vi.fn(async () => ({ pts: 1 }));
		const adapter = makeAdapter({ scoreFn: scoreSpy });
		await runMode("agg", { taskId: "t", k: 1, adapter, propose: simplePropose, select: simpleSelect });
		expect(scoreSpy).not.toHaveBeenCalled();
	});

	it("RunViews passed to select have no score keys", async () => {
		const scoreSpy = vi.fn(async () => ({ pts: 1 }));
		const adapter = makeAdapter({ scoreFn: scoreSpy });
		let candidatesSeen: RunView[] = [];
		await runMode("agg", {
			taskId: "t",
			k: 1,
			adapter,
			propose: simplePropose,
			select: async (args) => {
				candidatesSeen = args.candidates;
				return { choiceLabel: args.candidates[0].label, rationale: "first" };
			},
		});
		const serialized = JSON.stringify(candidatesSeen);
		expect(serialized).not.toContain('"score"');
		expect(serialized).not.toContain('"pts"');
	});

	it("RunViews in propose observations have no score keys", async () => {
		const scoreSpy = vi.fn(async () => ({ pts: 99 }));
		const adapter = makeAdapter({ scoreFn: scoreSpy });
		let observationsSeen: RunView[] = [];
		await runMode("seq", {
			taskId: "t",
			k: 1,
			adapter,
			propose: async (args) => {
				observationsSeen = args.observations;
				return simplePropose(args);
			},
			select: simpleSelect,
		});
		const serialized = JSON.stringify(observationsSeen);
		expect(serialized).not.toContain('"score"');
	});

	it("judgeAfterSelection calls score once for winner only", async () => {
		const scoreSpy = vi.fn(async () => ({ pts: 42 }));
		const adapter = makeAdapter({ scoreFn: scoreSpy });
		const result = await runMode("agg", { taskId: "t", k: 1, adapter, propose: simplePropose, select: simpleSelect });
		expect(scoreSpy).not.toHaveBeenCalled();
		await judgeAfterSelection({ adapter, result, taskId: "t" });
		expect(scoreSpy).toHaveBeenCalledTimes(1);
		const calls = scoreSpy.mock.calls as unknown as Array<[ScoreArgs]>;
		expect(calls[0]?.[0].runId).toContain(result.selectedLabel);
	});
});

// ─── judgeAfterSelection ──────────────────────────────────────────────────────

describe("judgeAfterSelection", () => {
	async function judgeForAgg(adapter: HarnessAdapter, cache?: Map<string, Record<string, unknown>>) {
		const result = await runMode("agg", { taskId: "t", k: 1, adapter, propose: simplePropose, select: simpleSelect });
		return judgeAfterSelection({ adapter, result, taskId: "t", cache });
	}

	it("score null → judgeFailed: true", async () => {
		const judgment = await judgeForAgg(makeAdapter({ scoreFn: async () => null }));
		expect(judgment[0].judgeFailed).toBe(true);
		expect(judgment[0].score).toBeNull();
	});

	it("score null not cached — subsequent call invokes judge again", async () => {
		const scoreSpy = vi.fn(async () => null);
		const adapter = makeAdapter({ scoreFn: scoreSpy });
		const cache = new Map<string, Record<string, unknown>>();
		for (let i = 0; i < 2; i += 1) await judgeForAgg(adapter, cache);
		expect(scoreSpy).toHaveBeenCalledTimes(2);
	});

	it("score throws → judgeFailed: true", async () => {
		const adapter = makeAdapter({
			scoreFn: async () => {
				throw new Error("judge exploded");
			},
		});
		const judgment = await judgeForAgg(adapter);
		expect(judgment[0].judgeFailed).toBe(true);
		expect(judgment[0].score).toBeNull();
	});

	it("cache hit → score called once only", async () => {
		const scoreSpy = vi.fn(async () => ({ pts: 5 }));
		const adapter = makeAdapter({ scoreFn: scoreSpy });
		const cache = new Map<string, Record<string, unknown>>();
		for (let i = 0; i < 2; i += 1) await judgeForAgg(adapter, cache);
		expect(scoreSpy).toHaveBeenCalledTimes(1);
	});

	it("no score fn → judgeFailed: true", async () => {
		const judgment = await judgeForAgg(makeAdapter());
		expect(judgment[0].judgeFailed).toBe(true);
	});
});

// ─── selector fallback ────────────────────────────────────────────────────────

describe("selector fallback", () => {
	it("invalid choiceLabel → fallback to first delivered candidate", async () => {
		const result = await runParallel({
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: async () => ({ choiceLabel: "nonexistent-label-xyz", rationale: "bad" }),
		});
		// selectedLabel should be a real candidate
		const labels = result.runViews.map((rv) => rv.label);
		expect(labels).toContain(result.selectedLabel);
		// __selector__ in fellBackLabels
		expect(result.fellBackLabels).toContain("__selector__");
	});

	it("selector throws → fallback, __selector__ in fellBackLabels", async () => {
		const result = await runParallel({
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: async () => {
				throw new Error("selector exploded");
			},
		});
		const labels = result.runViews.map((rv) => rv.label);
		expect(labels).toContain(result.selectedLabel);
		expect(result.fellBackLabels).toContain("__selector__");
	});
});

// ─── rollout crash/timeout isolation ─────────────────────────────────────────

describe("rollout crash/timeout isolation", () => {
	async function runInv1Crash(
		materializeAndRunFn: (args: MaterializeArgs) => Promise<MaterializeResult>,
		timeoutMs?: number,
	) {
		const adapter = makeAdapter({ materializeAndRunFn });
		const result = await runParallel({
			taskId: "t",
			k: 1,
			adapter,
			propose: simplePropose,
			select: simpleSelect,
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		});
		return { result, inv1View: result.runViews.find((rv) => rv.label === "inv1") };
	}

	const okMaterialize = async (args: MaterializeArgs): Promise<MaterializeResult> => ({
		runDir: `/ok/${args.runId}`,
		ok: true,
		delivered: true,
		wallMs: 5,
		trajectory: "",
		deliverableText: "",
	});

	it("one materializeAndRun throws → run completes with failed RunView", async () => {
		const { result, inv1View } = await runInv1Crash(async (args) => {
			if (args.stageLabel === "inv1") throw new Error("boom");
			return okMaterialize(args);
		});
		expect(inv1View?.ok).toBe(false);
		expect(inv1View?.error).toContain("boom");
		expect(result.selectedLabel).toBeDefined();
	});

	it("timeout → RunView with error containing 'timeout after Xms'", async () => {
		let dangleResolve: (() => void) | undefined;
		const { inv1View } = await runInv1Crash(async (args) => {
			if (args.stageLabel === "inv1") {
				await new Promise<void>((r) => {
					dangleResolve = r;
				});
				return { runDir: "", ok: false, delivered: false, wallMs: 0, trajectory: "", deliverableText: "" };
			}
			return okMaterialize(args);
		}, 40);
		expect(inv1View?.ok).toBe(false);
		expect(inv1View?.error).toMatch(/timeout after 40ms/);
		dangleResolve?.();
	});

	it("all timers cleared after successful run", async () => {
		// If timers leak, vitest --pool=forks would hang. This run must complete cleanly.
		const result = await runParallel({
			taskId: "t",
			k: 1,
			adapter: makeAdapter(),
			propose: simplePropose,
			select: simpleSelect,
			timeoutMs: 500,
		});
		expect(result.mode).toBe("agg");
	});
});
