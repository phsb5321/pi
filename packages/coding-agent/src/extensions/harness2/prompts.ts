/**
 * The Harness² prompt builders: blind selection, harness proposal, and the compose stage that
 * merges proven components. Task text arrives as `BenchPrompts` values, never as branches.
 *
 * Ported from Google Research's Harness² (`harness2/core/prompts.py`, functions `select`,
 * `propose` and `aggregate`). Copyright 2026 Google LLC, licensed under the Apache License,
 * Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Adapted for Pi: no prompt here
 * names a rubric, a score or a judge, and the reply carries the tree instead of disk edits.
 */

import { type BenchPrompts, deliverableWordOf, domainWordOf, validateBenchPrompts } from "./bench-prompts.ts";
import type { HarnessTree } from "./parse.ts";
import {
	ANSWER_FREE,
	ANSWER_FREE_SELECT,
	CONFORMANCE_BLOCK,
	EVIDENCE_BOUNDARY,
	EVIDENCE_BOUNDARY_SELECT,
	generalizeBlock,
	KEEP_BASE_NOTE,
	POOL_FINALS_SELECT,
	POOL_MIXED_SELECT,
	SURFACE_PI_TABLE,
	tidy,
	VALUE_TAIL,
} from "./prompt-blocks.ts";

export { type ChoiceResponse, type HarnessTree, parseChoiceResponse, parseFileEnvelopes } from "./parse.ts";
export {
	ANSWER_FREE,
	ANSWER_FREE_SELECT,
	CONFORMANCE_BLOCK,
	EVIDENCE_BOUNDARY,
	EVIDENCE_BOUNDARY_SELECT,
	GENERALIZE_TEMPLATE,
	generalizeBlock,
	KEEP_BASE_NOTE,
	POOL_FINALS_SELECT,
	POOL_MIXED_SELECT,
	SURFACE_PI_TABLE,
	tidy,
	VALUE_TAIL,
} from "./prompt-blocks.ts";

/** Which pool the selector is choosing from: `"mixed"` still contains the unmodified base. */
export type PoolKind = "mixed" | "finals";

/** One run's readable evidence, already anonymised. */
export interface AnonTrajectory {
	anonId: string;
	text: string;
}

/** One candidate harness and the evidence its own run produced. */
export interface CandidateTree {
	anonId: string;
	tree: HarnessTree;
	evidence?: string;
}

/** Everything `buildProposePrompt` interpolates. */
export interface ProposePromptArgs {
	bp: BenchPrompts;
	baseTree: HarnessTree;
	trajectories: readonly AnonTrajectory[];
	surfaceTable?: string;
	priorProblems?: readonly string[];
}

/** Everything `buildProbeComposePrompt` interpolates. */
export interface ProbeComposePromptArgs {
	bp: BenchPrompts;
	baseTree: HarnessTree;
	candidates: readonly CandidateTree[];
	conflicts?: readonly string[];
	surfaceTable?: string;
	priorProblems?: readonly string[];
}

const SELECT_LEAD = `You are choosing which of {n} candidate answers should be delivered to the person who asked
for this work.`;

const SELECT_LOOKING_AT = `# WHAT YOU ARE LOOKING AT

Each candidate below is what one agent run produced for the SAME request, rendered as the
{deliverable} it delivered.{assets}

You are choosing between ARTIFACTS. You are not told how any of them was produced and you
cannot see the runs that made them, so judge each one on what it is, against the request and
the source -- never on how impressive or thorough it sounds.`;

const SELECT_DECIDE_HEAD = "# HOW TO DECIDE, IN THIS ORDER";

const SELECT_DELIVERY = `1. DELIVERY. Is every {deliverable} named by the instructions present, in the requested form,
with every named part?`;

const SELECT_FIDELITY = `3. FIDELITY. Check the claims against the source material the work was done from. Verify the
facts, data, names, figures and constraints a candidate asserts -- do not take its word for
them, and do not settle for whether it sounds authoritative. Reject invented specifics. Where
candidates disagree, the source decides it; where the source is silent, prefer the candidate
that says so over the one that fills the gap confidently.`;

const SELECT_CONSISTENCY = `4. INTERNAL CONSISTENCY. Does the artifact agree with itself? Totals that match their rows,
figures that agree between a summary and the table it summarises, cross-references that
resolve, counts that match the number of items actually present. A number that contradicts
another number in the same artifact is a defect even when you cannot tell which one is wrong.`;

const SELECT_FITNESS = `5. OPERATIONAL FITNESS. Is this the right kind of artifact, and can the intended person or
system actually use, run, open, import or act on it without reconstructing missing work? Judge
this as the requester's downstream consumer, not as a reviewer wanting to be convinced -- an
addition that helps a human read the file but breaks an importer is a cost, not a benefit.`;

const SELECT_FINISH = `6. FINISH. No placeholders, TODOs, unresolved notes, broken references, empty required fields,
visibly incomplete sections, or content that does not match its declared format. A
renderer-truncation marker inserted for this comparison is not a defect in the original
artifact; judge only what is actually visible.`;

const SELECT_TAIL = `Length and polish are not merits in themselves. A shorter, correct, complete, exactly-shaped
answer beats a longer one with a gap or an embellishment.`;

const SELECT_OUTPUT_FORMAT = `# OUTPUT FORMAT

First the reasoning, then the choice as the very last thing:

<why>
At most 6 lines. Name the criterion that decided it, and the closest runner-up with the
specific thing that cost it the pick. If you rejected a candidate on CONFORMANCE, say which
field, column or section.
</why>

CHOICE: <the id of the single candidate to submit>`;

/**
 * The blind-selection mission: choose one of `n` candidate answers to deliver. Throws when
 * fewer than two candidates are offered, because there is then nothing to select between.
 */
export function buildSelectPrompt(
	bp: BenchPrompts,
	n: number,
	poolKind: PoolKind = "mixed",
	assetsNote?: string,
): string {
	validateBenchPrompts(bp);
	if (!Number.isInteger(n) || n < 2) {
		throw new Error(`selection needs at least 2 candidates, got ${n}`);
	}
	const deliverable = deliverableWordOf(bp);
	const note = assetsNote?.trim() ?? "";
	const assets = note === "" ? "" : ` ${note}`;
	const parts = [
		SELECT_LEAD.replaceAll("{n}", String(n)),
		workBlock(bp),
		lensBlock(bp),
		poolKind === "mixed" ? POOL_MIXED_SELECT : POOL_FINALS_SELECT,
		fillLookingAt(deliverable, assets),
		selectDecisionBlock(bp, deliverable),
		checksBlock(bp),
		ANSWER_FREE_SELECT,
		EVIDENCE_BOUNDARY_SELECT,
		SELECT_OUTPUT_FORMAT,
	];
	return tidy(joinBlocks(parts));
}

/** The "what you are looking at" block with the task's own words in it. */
function fillLookingAt(deliverable: string, assets: string): string {
	const filled = SELECT_LOOKING_AT.replaceAll("{deliverable}", deliverable);
	return filled.replaceAll("{assets}", assets);
}

/** The ordered criteria the selector applies, with the task's own slots folded in. */
function selectDecisionBlock(bp: BenchPrompts, deliverable: string): string {
	const lead = bp.selectionLead?.trim() ?? "";
	const conformanceOff = bp.selectionConformance === "off";
	const parts = [
		SELECT_DECIDE_HEAD,
		lead === "" ? "" : `0. ${lead}`,
		SELECT_DELIVERY.replaceAll("{deliverable}", deliverable),
		conformanceOff ? "" : CONFORMANCE_BLOCK,
		SELECT_FIDELITY,
		SELECT_CONSISTENCY,
		SELECT_FITNESS,
		SELECT_FINISH,
		conformanceOff ? VALUE_TAIL : "",
		SELECT_TAIL,
	];
	return joinBlocks(parts);
}

const PROPOSE_LEAD = `You are adapting an autonomous agent's harness: the prompts, rules, skills, subagents and
scripts it works under. The model weights do not change; only the harness does.`;

const HOW_TO_DECIDE = `# HOW TO DECIDE WHAT TO CHANGE

Every edit must trace to a moment in the evidence. For each one ask: which run did what, and
would this text have changed it? If you cannot name the moment, the edit is speculation and
costs context for nothing. Prefer, in order:
  1. a DIVERGENCE -- the runs disagreed, so the agent can already do it and just needs telling.
     This is the cheapest win.
  2. a repeated concrete failure -- the same error or omission in every run.
  3. a risk visible in a trajectory but not yet realised.

Do not fix what the runs already got right, and do not restate what the harness already says
clearly; duplicated instruction dilutes the rest. Do not hedge toward an average or try to
cover every base -- commit to the single most defensible version.`;

const TREE_OUTPUT_FORMAT = `# OUTPUT FORMAT

Reply with the COMPLETE harness tree and nothing else. One block per file, in this exact shape:

=== FILE: AGENTS.md ===
<the whole contents of the file>
=== END FILE ===

Every file the harness should contain needs a block, including the ones you are keeping
unchanged: a path with no block is removed from the harness. Prose outside the blocks is
ignored, so there is nowhere to put your reasoning except into the files themselves.`;

const PROBLEMS_LEAD = `# FIX THESE PROBLEMS FROM YOUR PREVIOUS ATTEMPT

Validation rejected your last proposal and nothing from it was kept. Every problem listed here
must be gone from this attempt:`;

/**
 * The proposer mission: read the evidence, then reply with the whole harness tree. A non-empty
 * `priorProblems` is the verbatim validation feedback from the previous attempt.
 */
export function buildProposePrompt(args: ProposePromptArgs): string {
	const { bp, baseTree, trajectories } = args;
	validateBenchPrompts(bp);
	const parts = [
		PROPOSE_LEAD,
		workBlock(bp),
		lensBlock(bp),
		generalizeBlock(domainWordOf(bp)),
		HOW_TO_DECIDE,
		leversBlock(bp),
		yardstickBlock(bp),
		ANSWER_FREE,
		EVIDENCE_BOUNDARY,
		args.surfaceTable ?? SURFACE_PI_TABLE,
		`# THE CURRENT HARNESS\n\n${renderTree(baseTree)}`,
		`# THE EVIDENCE\n\n${renderTrajectories(trajectories)}`,
		TREE_OUTPUT_FORMAT,
		problemsBlock(args.priorProblems),
	];
	return tidy(joinBlocks(parts));
}

const COMPOSE_LEAD = `You are composing THE final harness for one piece of work in this {domain}. What you emit is
what gets adopted, and every rule that bound the candidate proposers binds you -- merging an
edit does not launder it.`;

const COMPOSE_JOB = `# YOUR JOB

You have the base harness and {n} candidate harness{plural} built on it, each with the evidence
its own run produced. Compose ONE harness. All of these are valid, judged only on what the runs
support:
- MERGE across candidates -- the expected outcome when two components each earn their place.
  Resolve the overlaps rather than concatenating them: two rules that say the same thing in
  different words cost twice and contradict each other at the edges.
- ADOPT ONE WHOLESALE if a single candidate is simply the best state.
- KEEP_BASE.

Respect the prompt budget: a merged harness that doubles the always-on text is worse than
either candidate. Ground verified workspace facts in the rules, and keep the procedure general
enough for the next task in this area to use it.`;

const CONFLICTS_LEAD = `# THESE PATHS CONFLICT

More than one candidate changed each of these, in different ways. Pick the version the evidence
supports, or write a third that keeps what each was for. Do not paste both:`;

/**
 * The compose mission: merge the components that the probed candidates showed to work into one
 * harness. Conflicting edits are named so the model resolves them instead of concatenating.
 */
export function buildProbeComposePrompt(args: ProbeComposePromptArgs): string {
	const { bp, baseTree, candidates } = args;
	validateBenchPrompts(bp);
	const parts = [
		COMPOSE_LEAD.replaceAll("{domain}", domainWordOf(bp)),
		workBlock(bp),
		lensBlock(bp),
		composeJobBlock(candidates.length),
		conflictsBlock(args.conflicts),
		generalizeBlock(domainWordOf(bp)),
		yardstickBlock(bp),
		ANSWER_FREE,
		EVIDENCE_BOUNDARY,
		args.surfaceTable ?? SURFACE_PI_TABLE,
		`# THE BASE HARNESS\n\n${renderTree(baseTree)}`,
		`# THE CANDIDATES\n\n${renderCandidateTrees(candidates)}`,
		TREE_OUTPUT_FORMAT,
		problemsBlock(args.priorProblems),
	];
	return tidy(joinBlocks(parts));
}

/** What the compose stage is being asked to do across `n` candidate harnesses. */
function composeJobBlock(n: number): string {
	const counted = COMPOSE_JOB.replaceAll("{n}", String(n));
	const job = counted.replaceAll("{plural}", n === 1 ? "" : "es");
	return `${job}\n\n${KEEP_BASE_NOTE}`;
}

/** Paths two candidates edited differently, which the composer has to decide rather than stack. */
function conflictsBlock(conflicts: readonly string[] | undefined): string {
	if (conflicts === undefined || conflicts.length === 0) {
		return "";
	}
	return `${CONFLICTS_LEAD}\n\n${bullets(conflicts)}`;
}

/** The previous attempt's validation problems, verbatim: the retry feedback. */
function problemsBlock(problems: readonly string[] | undefined): string {
	if (problems === undefined || problems.length === 0) {
		return "";
	}
	return `${PROBLEMS_LEAD}\n\n${bullets(problems)}`;
}

function bullets(items: readonly string[]): string {
	return items.map((item) => `- ${item}`).join("\n");
}

function joinBlocks(parts: readonly string[]): string {
	return parts.filter((part) => part !== "").join("\n\n");
}

function workBlock(bp: BenchPrompts): string {
	return `# THE WORK\n\n${bp.work.trim()}`;
}

function lensBlock(bp: BenchPrompts): string {
	const body = bp.domainGuidance?.trim() ?? "";
	return body === "" ? "" : `# DOMAIN AND TASK LENS\n\n${body}`;
}

function yardstickBlock(bp: BenchPrompts): string {
	const body = bp.yardstick?.trim() ?? "";
	return body === "" ? "" : `# WHAT GOOD PROCESS LOOKS LIKE HERE\n\n${body}`;
}

function checksBlock(bp: BenchPrompts): string {
	const body = bp.selectionChecks?.trim() ?? "";
	return body === "" ? "" : `# WHAT CORRECTNESS MEANS FOR THIS WORK\n\n${body}`;
}

/** The task's own levers for each dimension, when the adapter supplies them. */
function leversBlock(bp: BenchPrompts): string {
	const inv = bp.invLevers?.trim() ?? "";
	const dom = bp.domLevers?.trim() ?? "";
	if (inv === "" && dom === "") {
		return "";
	}
	const parts = ["# LEVERS THAT ARE KNOWN TO MATTER HERE"];
	if (inv !== "") {
		parts.push(`How the agent works:\n\n${inv}`);
	}
	if (dom !== "") {
		parts.push(`What a practitioner knows:\n\n${dom}`);
	}
	return parts.join("\n\n");
}

/** A harness tree in the same envelope format the reply must use, sorted for a stable prompt. */
export function renderTree(tree: HarnessTree): string {
	const paths = Object.keys(tree).sort();
	if (paths.length === 0) {
		return "(the harness is empty: every component would be new)";
	}
	const blocks = paths.map((path) => `=== FILE: ${path} ===\n${tree[path]}\n=== END FILE ===`);
	return blocks.join("\n\n");
}

/** The anonymised trajectories, sorted by id so the prompt's token order is stable. */
function renderTrajectories(trajectories: readonly AnonTrajectory[]): string {
	if (trajectories.length === 0) {
		return "(no run evidence was produced for this task)";
	}
	const sorted = [...trajectories].sort((left, right) => left.anonId.localeCompare(right.anonId));
	return sorted.map((entry) => `[RUN ${entry.anonId}]\n\n${entry.text}`).join("\n\n");
}

/** Each candidate harness with the evidence its own run produced, sorted by id. */
function renderCandidateTrees(candidates: readonly CandidateTree[]): string {
	if (candidates.length === 0) {
		return "(no candidate harness was produced)";
	}
	const sorted = [...candidates].sort((left, right) => left.anonId.localeCompare(right.anonId));
	return sorted.map(renderCandidateTree).join("\n\n");
}

function renderCandidateTree(candidate: CandidateTree): string {
	const evidence = candidate.evidence?.trim() ?? "";
	const run = evidence === "" ? "(this candidate has no run evidence)" : evidence;
	const head = `[CANDIDATE ${candidate.anonId}]`;
	return `${head}\n\n${renderTree(candidate.tree)}\n\nIts run:\n\n${run}`;
}
