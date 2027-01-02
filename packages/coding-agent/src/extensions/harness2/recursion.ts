// Harness² Propose–Probe–Compose orchestration engine (agg / seq modes).

// ─── types ────────────────────────────────────────────────────────────────────

/** Relative-path → content map for a harness tree. */
export type HarnessTree = Record<string, string>;

/** What the engine knows about one finished rollout. Never carries a score. */
export interface RunView {
	label: string;
	runId: string;
	runDir: string;
	ok: boolean;
	delivered: boolean;
	wallMs: number;
	error?: string;
}

/** One propose/compose stage record written to the ledger. */
export interface StageRecord {
	name: string;
	role: "propose" | "probe" | "compose" | "select" | "base";
	attempt: number;
	tree: HarnessTree;
	decisionNote: string;
	fellBack: boolean;
	validationErrors: string[];
}

/** Full result of one agg or seq run. */
export class ModeResult {
	readonly mode: "agg" | "seq";
	readonly taskId: string;
	readonly stages: StageRecord[];
	readonly finalTree: HarnessTree;
	readonly selectedLabel: string;
	readonly ok: boolean;
	readonly fellBackLabels: string[];
	readonly runViews: RunView[];

	constructor(init: {
		mode: "agg" | "seq";
		taskId: string;
		stages: StageRecord[];
		finalTree: HarnessTree;
		selectedLabel: string;
		ok: boolean;
		fellBackLabels: string[];
		runViews: RunView[];
	}) {
		this.mode = init.mode;
		this.taskId = init.taskId;
		this.stages = init.stages;
		this.finalTree = init.finalTree;
		this.selectedLabel = init.selectedLabel;
		this.ok = init.ok;
		this.fellBackLabels = init.fellBackLabels;
		this.runViews = init.runViews;
	}

	/** Labels of stages that fell back to baseTree. */
	fellBack(): string[] {
		return this.fellBackLabels;
	}

	toDict(): Record<string, unknown> {
		return {
			mode: this.mode,
			taskId: this.taskId,
			stages: this.stages,
			finalTree: this.finalTree,
			selectedLabel: this.selectedLabel,
			ok: this.ok,
			fellBackLabels: this.fellBackLabels,
			runViews: this.runViews,
		};
	}

	toJSON(): Record<string, unknown> {
		return this.toDict();
	}
}

/** Args passed to adapter.materializeAndRun. */
export interface MaterializeArgs {
	taskId: string;
	tree: HarnessTree;
	runId: string;
	stageLabel: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** Result from adapter.materializeAndRun. */
export interface MaterializeResult {
	runDir: string;
	ok: boolean;
	delivered: boolean;
	wallMs: number;
	trajectory: string;
	deliverableText: string;
	error?: string;
}

/** Args for adapter.score. Called only post-selection by judgeAfterSelection. */
export interface ScoreArgs {
	runDir: string;
	taskId: string;
	runId: string;
}

/**
 * Pi-native adapter interface. score is optional and MUST NOT be invoked
 * inside runParallel/runSequential (answer-free firewall).
 */
export interface HarnessAdapter {
	readonly baseTree: HarnessTree;
	validateTree(tree: HarnessTree): string[];
	materializeAndRun(args: MaterializeArgs): Promise<MaterializeResult>;
	score?(args: ScoreArgs): Promise<Record<string, unknown> | null>;
}

/** Args for the propose callback. priorProblems carries last validation errors on retries. */
export interface ProposeArgs {
	taskId: string;
	stageLabel: string;
	baseTree: HarnessTree;
	contextTrees?: HarnessTree[];
	observations: RunView[];
	priorProblems?: string[];
}

/** Args for the compose callback. priorProblems carries last validation errors on retries. */
export interface ComposeArgs {
	taskId: string;
	baseTree: HarnessTree;
	candidateTrees: Array<{ label: string; tree: HarnessTree; observations: RunView[] }>;
	priorProblems?: string[];
}

/** Args for the select callback. candidates carry ONLY RunViews — no score field. */
export interface SelectArgs {
	taskId: string;
	candidates: RunView[];
	mode: "agg" | "seq";
}

/** All deps and configuration for one run. */
export interface RecursionArgs {
	taskId: string;
	k: number;
	adapter: HarnessAdapter;
	propose: (args: ProposeArgs) => Promise<{ tree: HarnessTree; note?: string }>;
	compose?: (args: ComposeArgs) => Promise<{ tree: HarnessTree; note?: string }>;
	select: (args: SelectArgs) => Promise<{ choiceLabel: string; rationale: string; fellBack?: boolean }>;
	/** Maximum retries per propose/compose stage beyond the first attempt (default 2). */
	maxRetries?: number;
	timeoutMs?: number;
	/** Called once after each concurrent phase settles, in canonical input order. */
	onStages?: (stages: readonly StageRecord[]) => void;
}

// ─── internal helpers ─────────────────────────────────────────────────────────

function makeFallbackStage(
	name: string,
	role: StageRecord["role"],
	baseTree: HarnessTree,
	decisionNote: string,
	attempt: number,
	validationErrors: string[],
): StageRecord {
	return { name, role, attempt, tree: { ...baseTree }, decisionNote, fellBack: true, validationErrors };
}

/** Materialise and roll one stage; errors become failed RunViews, never throws. */
async function rollOut(
	adapter: HarnessAdapter,
	taskId: string,
	label: string,
	tree: HarnessTree,
	timeoutMs?: number,
): Promise<RunView> {
	const runId = `${taskId}-${label}`;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const start = Date.now();

	let timeoutPromise: Promise<never> | undefined;
	if (timeoutMs != null) {
		timeoutPromise = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new Error(`timeout after ${timeoutMs}ms`));
			}, timeoutMs);
		});
	}

	try {
		const work = adapter.materializeAndRun({
			taskId,
			tree,
			runId,
			stageLabel: label,
			timeoutMs,
			signal: controller.signal,
		});
		const result = timeoutPromise != null ? await Promise.race([work, timeoutPromise]) : await work;
		if (timer != null) {
			clearTimeout(timer);
		}
		return {
			label,
			runId,
			runDir: result.runDir,
			ok: result.ok,
			delivered: result.delivered,
			wallMs: Date.now() - start,
			error: result.error,
		};
	} catch (err) {
		if (timer != null) {
			clearTimeout(timer);
		}
		const msg = err instanceof Error ? err.message : String(err);
		return { label, runId, runDir: "", ok: false, delivered: false, wallMs: Date.now() - start, error: msg };
	}
}

/**
 * Roll many harnesses concurrently via Promise.allSettled.
 * Results are returned in canonical input order after all settle.
 */
async function rollMany(
	adapter: HarnessAdapter,
	taskId: string,
	items: ReadonlyArray<{ label: string; tree: HarnessTree }>,
	timeoutMs?: number,
): Promise<RunView[]> {
	const settled = await Promise.allSettled(
		items.map((item) => rollOut(adapter, taskId, item.label, item.tree, timeoutMs)),
	);
	return settled.map((result, i) => {
		if (result.status === "fulfilled") {
			return result.value;
		}
		const label = items[i].label;
		const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
		return { label, runId: `${taskId}-${label}`, runDir: "", ok: false, delivered: false, wallMs: 0, error: msg };
	});
}

/**
 * Propose with retry/validation loop.
 * Calls propose up to 1 + maxRetries times; passes last validation errors as priorProblems on retries.
 * Falls back to baseTree on exhaustion or execution failure.
 */
type StageRole = "propose" | "compose";

async function retryValidatedStage(
	label: string,
	role: StageRole,
	baseTree: HarnessTree,
	validate: (tree: HarnessTree) => string[],
	callStage: (priorProblems?: string[]) => Promise<{ tree: HarnessTree; note?: string }>,
	maxRetries: number,
): Promise<StageRecord> {
	const allValidationErrors: string[] = [];
	let lastErrors: string[] = [];
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		let result: { tree: HarnessTree; note?: string };
		try {
			result = await callStage(attempt === 0 ? undefined : lastErrors);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return makeFallbackStage(label, role, baseTree, msg.slice(0, 400), attempt + 1, allValidationErrors);
		}
		const errors = validate(result.tree);
		if (errors.length === 0) {
			return {
				name: label,
				role,
				attempt: attempt + 1,
				tree: result.tree,
				decisionNote: result.note ?? "",
				fellBack: false,
				validationErrors: [],
			};
		}
		lastErrors = errors;
		allValidationErrors.push(...errors);
	}
	return makeFallbackStage(
		label,
		role,
		baseTree,
		lastErrors.join("; ").slice(0, 400),
		maxRetries + 1,
		allValidationErrors,
	);
}

function proposeWithRetry(
	label: string,
	role: "propose",
	baseTree: HarnessTree,
	adapter: HarnessAdapter,
	propose: (args: ProposeArgs) => Promise<{ tree: HarnessTree; note?: string }>,
	baseArgs: Omit<ProposeArgs, "priorProblems">,
	maxRetries: number,
): Promise<StageRecord> {
	return retryValidatedStage(
		label,
		role,
		baseTree,
		adapter.validateTree,
		(p?: string[]) => propose({ ...baseArgs, priorProblems: p }),
		maxRetries,
	);
}

function composeWithRetry(
	label: string,
	baseTree: HarnessTree,
	adapter: HarnessAdapter,
	compose: (args: ComposeArgs) => Promise<{ tree: HarnessTree; note?: string }>,
	baseArgs: Omit<ComposeArgs, "priorProblems">,
	maxRetries: number,
): Promise<StageRecord> {
	return retryValidatedStage(
		label,
		"compose",
		baseTree,
		adapter.validateTree,
		(p?: string[]) => compose({ ...baseArgs, priorProblems: p }),
		maxRetries,
	);
}

/** First delivered candidate; falls back to first candidate if none delivered. */
function pickFallbackLabel(candidates: RunView[]): string {
	return (candidates.find((rv) => rv.delivered) ?? candidates[0])?.label ?? "base";
}

/** Call select callback; fall back to first delivered candidate on invalid choice or throw. */
async function selectWinner(
	taskId: string,
	mode: "agg" | "seq",
	candidates: RunView[],
	treeMap: Map<string, HarnessTree>,
	select: RecursionArgs["select"],
): Promise<{ selectedLabel: string; finalTree: HarnessTree; selectorFellBack: boolean }> {
	let choiceLabel: string;
	let selectorFellBack = false;
	try {
		const res = await select({ taskId, candidates, mode });
		if (candidates.some((rv) => rv.label === res.choiceLabel)) {
			choiceLabel = res.choiceLabel;
			selectorFellBack = res.fellBack ?? false;
		} else {
			choiceLabel = pickFallbackLabel(candidates);
			selectorFellBack = true;
		}
	} catch {
		choiceLabel = pickFallbackLabel(candidates);
		selectorFellBack = true;
	}
	const finalTree = treeMap.get(choiceLabel) ?? {};
	return { selectedLabel: choiceLabel, finalTree, selectorFellBack };
}

/** Build the compose callback — use provided or synthesise from propose. */
function buildCompose(
	compose: RecursionArgs["compose"],
	propose: RecursionArgs["propose"],
): (args: ComposeArgs) => Promise<{ tree: HarnessTree; note?: string }> {
	if (compose != null) {
		return compose;
	}
	return (args: ComposeArgs) =>
		propose({
			taskId: args.taskId,
			stageLabel: "compose",
			baseTree: args.baseTree,
			contextTrees: args.candidateTrees.map((c) => c.tree),
			observations: args.candidateTrees.flatMap((c) => c.observations),
			priorProblems: args.priorProblems,
		});
}

// ─── public API ───────────────────────────────────────────────────────────────

/**
 * "agg" parallel mode: 2k independent propose stages, then k compose/aggregate stages.
 * Faithful to recursion.py run_parallel. score is never called here (answer-free firewall).
 */
async function finalizeModeResult(
	mode: "agg" | "seq",
	taskId: string,
	allRunViews: RunView[],
	baseView: RunView,
	candidateViews: RunView[],
	allStages: StageRecord[],
	treeMap: Map<string, HarnessTree>,
	select: RecursionArgs["select"],
): Promise<ModeResult> {
	const finalists = [baseView, ...candidateViews];
	const { selectedLabel, finalTree, selectorFellBack } = await selectWinner(taskId, mode, finalists, treeMap, select);
	const selectedView = allRunViews.find((rv) => rv.label === selectedLabel);
	const fellBackLabels = allStages.filter((s) => s.fellBack).map((s) => s.name);
	if (selectorFellBack && !fellBackLabels.includes("__selector__")) {
		fellBackLabels.push("__selector__");
	}
	return new ModeResult({
		mode,
		taskId,
		stages: allStages,
		finalTree,
		selectedLabel,
		ok: selectedView?.delivered === true,
		fellBackLabels,
		runViews: allRunViews,
	});
}

async function startRunContext(args: RecursionArgs) {
	const { taskId, k, adapter, propose, compose, select, maxRetries = 2, timeoutMs, onStages } = args;
	const { baseTree } = adapter;
	const treeMap = new Map<string, HarnessTree>([["base", baseTree]]);
	const allRunViews: RunView[] = [];
	const allStages: StageRecord[] = [];
	const baseView = await rollOut(adapter, taskId, "base", baseTree, timeoutMs);
	allRunViews.push(baseView);
	return {
		taskId,
		k,
		adapter,
		propose,
		compose,
		select,
		maxRetries,
		timeoutMs,
		onStages,
		baseTree,
		treeMap,
		allRunViews,
		allStages,
		baseView,
	};
}

interface RunContextState {
	taskId: string;
	adapter: HarnessAdapter;
	timeoutMs?: number;
	onStages?: (stages: StageRecord[]) => void;
	treeMap: Map<string, HarnessTree>;
	allStages: StageRecord[];
}

async function recordAndRollStages(
	stages: StageRecord[],
	ctx: RunContextState,
	allRunViews: RunView[],
	alsoPushTo?: RunView[],
): Promise<RunView[]> {
	ctx.onStages?.(stages);
	for (const s of stages) {
		ctx.allStages.push(s);
		ctx.treeMap.set(s.name, s.tree);
	}
	const rolls = await rollMany(
		ctx.adapter,
		ctx.taskId,
		stages.map((s) => ({ label: s.name, tree: s.tree })),
		ctx.timeoutMs,
	);
	for (const rv of rolls) {
		allRunViews.push(rv);
		alsoPushTo?.push(rv);
	}
	return rolls;
}

export async function runParallel(args: RecursionArgs): Promise<ModeResult> {
	const ctx = await startRunContext(args);
	const { taskId, k, adapter, propose, select } = ctx;
	const { maxRetries, timeoutMs, onStages, baseTree } = ctx;
	const { treeMap, allRunViews, allStages, baseView, compose } = ctx;

	// Propose phase: inv1..invk, dom1..domk (2k stages)
	const proposeSpecs: Array<{ label: string }> = [];
	for (let i = 1; i <= k; i++) {
		for (const dim of ["inv", "dom"]) {
			proposeSpecs.push({ label: `${dim}${i}` });
		}
	}
	const proposeSettled = await Promise.allSettled(
		proposeSpecs.map((spec) =>
			proposeWithRetry(
				spec.label,
				"propose",
				baseTree,
				adapter,
				propose,
				{ taskId, stageLabel: spec.label, baseTree, observations: [baseView] },
				maxRetries,
			),
		),
	);
	const proposeStages = proposeSettled.map((r, i) =>
		r.status === "fulfilled"
			? r.value
			: makeFallbackStage(proposeSpecs[i].label, "propose", baseTree, String(r.reason), 1, []),
	);
	const proposeRolls = await recordAndRollStages(proposeStages, ctx, allRunViews);

	// Compose/agg phase: agg1..aggk (k stages)
	const effectiveCompose = buildCompose(compose, propose);
	const candidateTrees = proposeStages.map((s, i) => ({
		label: s.name,
		tree: s.tree,
		observations: proposeRolls[i] != null ? [proposeRolls[i]] : [],
	}));
	const aggLabels = Array.from({ length: k }, (_, i) => `agg${i + 1}`);
	const aggSettled = await Promise.allSettled(
		aggLabels.map((label) =>
			composeWithRetry(label, baseTree, adapter, effectiveCompose, { taskId, baseTree, candidateTrees }, maxRetries),
		),
	);
	const aggStages = aggSettled.map((r, i) =>
		r.status === "fulfilled"
			? r.value
			: makeFallbackStage(aggLabels[i], "compose", baseTree, String(r.reason), 1, []),
	);
	onStages?.(aggStages);
	for (const s of aggStages) {
		allStages.push(s);
		treeMap.set(s.name, s.tree);
	}

	// Roll agg trees
	const aggRolls = await rollMany(
		adapter,
		taskId,
		aggStages.map((s) => ({ label: s.name, tree: s.tree })),
		timeoutMs,
	);
	for (const rv of aggRolls) {
		allRunViews.push(rv);
	}

	// Select from base + agg candidates
	return finalizeModeResult("agg", taskId, allRunViews, baseView, aggRolls, allStages, treeMap, select);
}

/**
 * "seq" sequential mode: k rounds of (propose inv+dom → compose c_t), each feeding forward.
 * Faithful to recursion.py run_sequential. score is never called here.
 */
export async function runSequential(args: RecursionArgs): Promise<ModeResult> {
	const { taskId, k, adapter, baseTree, baseView, treeMap, allRunViews, allStages } = await startRunContext(args);
	const { propose, compose, select, timeoutMs } = args;
	const { maxRetries, onStages } = { maxRetries: args.maxRetries ?? 2, onStages: args.onStages };
	const ctx = { taskId, adapter, timeoutMs, onStages, treeMap, allStages };
	const historyViews: RunView[] = [baseView];

	const effectiveCompose = buildCompose(compose, propose);

	for (let t = 1; t <= k; t++) {
		// Propose inv_t, dom_t concurrently
		const roundSpecs = [`inv${t}`, `dom${t}`];
		const roundSettled = await Promise.allSettled(
			roundSpecs.map((label) =>
				proposeWithRetry(
					label,
					"propose",
					baseTree,
					adapter,
					propose,
					{ taskId, stageLabel: label, baseTree, observations: [...historyViews] },
					maxRetries,
				),
			),
		);
		const roundStages = roundSettled.map((r, i) =>
			r.status === "fulfilled"
				? r.value
				: makeFallbackStage(roundSpecs[i], "propose", baseTree, String(r.reason), 1, []),
		);
		const roundRolls = await recordAndRollStages(roundStages, ctx, allRunViews, historyViews);

		// Compose c_t
		const ck = `c${t}`;
		const roundCandidates = roundStages.map((s, i) => ({
			label: s.name,
			tree: s.tree,
			observations: roundRolls[i] != null ? [roundRolls[i]] : [],
		}));
		const compStage = await composeWithRetry(
			ck,
			baseTree,
			adapter,
			effectiveCompose,
			{ taskId, baseTree, candidateTrees: roundCandidates },
			maxRetries,
		);
		onStages?.([compStage]);
		allStages.push(compStage);
		treeMap.set(ck, compStage.tree);

		// Roll c_t
		const ckView = await rollOut(adapter, taskId, ck, compStage.tree, timeoutMs);
		allRunViews.push(ckView);
		historyViews.push(ckView);
	}

	// Select from base + c1..ck
	const cViews = allRunViews.filter((rv) => /^c\d+$/.test(rv.label));
	return finalizeModeResult("seq", taskId, allRunViews, baseView, cViews, allStages, treeMap, select);
}

/** Dispatch on mode token "agg" or "seq". Throws on unknown token. */
/** Dispatch on mode token "agg" (parallel) or "seq" (sequential). Rejects on unknown token. */
export function runMode(mode: string, args: RecursionArgs): Promise<ModeResult> {
	if (mode === "agg") {
		return runParallel(args);
	}
	if (mode === "seq") {
		return runSequential(args);
	}
	return Promise.reject(
		new Error(`unknown mode ${JSON.stringify(mode)}; expected "agg" (parallel) or "seq" (sequential)`),
	);
}

/**
 * Judge the committed winner after selection.
 * score is only invoked here — never inside runParallel/runSequential (answer-free firewall).
 * null return from score means judge failed; it is NOT treated as 0 and NOT cached.
 */
export async function judgeAfterSelection(args: {
	adapter: Pick<HarnessAdapter, "score">;
	result: ModeResult;
	taskId: string;
	cache?: Map<string, Record<string, unknown>>;
}): Promise<
	Array<{ runDir: string; runId: string; label: string; score: Record<string, unknown> | null; judgeFailed: boolean }>
> {
	const { adapter, result, taskId, cache } = args;
	const winner = result.runViews.find((rv) => rv.label === result.selectedLabel);
	if (winner == null) {
		return [];
	}

	const cacheKey = `${taskId}::${winner.runId}`;
	if (cache?.has(cacheKey)) {
		const cached = cache.get(cacheKey) as Record<string, unknown>;
		return [{ runDir: winner.runDir, runId: winner.runId, label: winner.label, score: cached, judgeFailed: false }];
	}

	if (adapter.score == null) {
		return [{ runDir: winner.runDir, runId: winner.runId, label: winner.label, score: null, judgeFailed: true }];
	}

	try {
		const score = await adapter.score({ runDir: winner.runDir, taskId, runId: winner.runId });
		if (score !== null && cache != null) {
			cache.set(cacheKey, score);
		}
		return [{ runDir: winner.runDir, runId: winner.runId, label: winner.label, score, judgeFailed: score === null }];
	} catch (err) {
		const _msg = err instanceof Error ? err.message : String(err);
		return [{ runDir: winner.runDir, runId: winner.runId, label: winner.label, score: null, judgeFailed: true }];
	}
}
