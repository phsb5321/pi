/**
 * Blind selection: anonymise the candidate outputs, ask a selector to pick one, and fall back
 * to a neutral candidate rather than guessing when the selector fails.
 *
 * Ported from Google Research's Harness² (`harness2/core/selection.py`: `order_graded_first`,
 * `assign_ids`, `_anon_id`, `selection_pool`, `_fallback`, `run_selection`, `trivial_selection`).
 * Copyright 2026 Google LLC, licensed under the Apache License, Version 2.0
 * (https://www.apache.org/licenses/LICENSE-2.0). Adapted for Pi: the selector is an injected
 * `complete(prompt)` callback and the evidence travels in the prompt, not in a workspace on disk.
 */

import { createHash } from "node:crypto";
import type { BenchPrompts } from "./bench-prompts.ts";
import { parseChoiceResponse } from "./parse.ts";
import { buildSelectPrompt, type PoolKind } from "./prompts.ts";

/** What selection knows about one finished run. It never carries a score. */
export interface CandidateRun {
	label: string;
	runId: string;
	ok: boolean;
	delivered: boolean;
	trajectory: string;
	deliverableText: string;
	files?: Record<string, string>;
}

/** How to assign anonymous ids: the same inputs always produce the same assignment. */
export interface AssignIdsOptions {
	taskId: string;
	k: number;
	mode: string;
}

/** Everything `runSelection` needs. `complete` is the only thing that talks to a model. */
export interface RunSelectionArgs {
	bp: BenchPrompts;
	candidates: readonly CandidateRun[];
	labels?: readonly string[];
	taskId?: string;
	mode?: string;
	poolKind?: PoolKind;
	baseLabel?: string;
	complete: (prompt: string, signal?: AbortSignal) => Promise<string>;
	maxPromptChars?: number;
	signal?: AbortSignal;
}

/** What selection decided, and how it got there. */
export interface SelectionResult {
	choiceLabel: string;
	anonChoice: string;
	rationale: string;
	fellBack: boolean;
	error?: string;
	mapping: Record<string, string>;
	dropped: string[];
	promptSent: string;
}

const DEFAULT_BASE_LABEL = "base";
const DEFAULT_MAX_PROMPT_CHARS = 120_000;
const MIN_CHARS_PER_CANDIDATE = 4_000;

/** `A`..`Z`, `AA`..`AZ`, `BA`...: spreadsheet column naming over a zero-based index. */
export function anonId(index: number): string {
	let out = "";
	let n = index + 1;
	while (n > 0) {
		const rem = (n - 1) % 26;
		n = Math.floor((n - 1) / 26);
		out = `${String.fromCharCode(65 + rem)}${out}`;
	}
	return out;
}

/**
 * Anonymous id to label, by canonical sort then a seeded shuffle: stable across reruns, and
 * independent of the order the caller listed the labels in.
 */
export function assignIds(labels: readonly string[], opts: AssignIdsOptions): Record<string, string> {
	const ordered = [...new Set(labels)].sort();
	shuffleInPlace(ordered, seedOf(opts));
	const mapping: Record<string, string> = {};
	for (const [index, label] of ordered.entries()) {
		mapping[anonId(index)] = label;
	}
	return mapping;
}

/** The reverse of `assignIds`: label to anonymous id. */
export function invertAssignments(mapping: Record<string, string>): Record<string, string> {
	const inverted: Record<string, string> = {};
	for (const [id, label] of Object.entries(mapping)) {
		inverted[label] = id;
	}
	return inverted;
}

/** The shuffle seed for one (task, k, mode) draw, as Harness² derives it: a hash of the triple. */
function seedOf(opts: AssignIdsOptions): number {
	const key = `${opts.taskId}|${opts.k}|${opts.mode}`;
	const digest = createHash("sha1").update(key).digest("hex");
	const high = Number.parseInt(digest.slice(0, 8), 16);
	const low = Number.parseInt(digest.slice(8, 16), 16);
	return (high ^ low) >>> 0;
}

/** Fisher-Yates driven by mulberry32, so one seed always produces one permutation. */
function createPrng(seed: number): { nextFloat(): number } {
	let state = seed | 0;
	const step = 0x6d2b79f5;
	return {
		nextFloat(): number {
			state = (state + step) | 0;
			let x = Math.imul(state ^ (state >>> 15), state | 1);
			x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
			return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
		},
	};
}

function shuffleInPlace(items: string[], seed: number): void {
	const rng = createPrng(seed);
	for (let i = items.length - 1; i > 0; i -= 1) {
		const j = Math.floor(rng.nextFloat() * (i + 1));
		[items[i], items[j]] = [items[j], items[i]];
	}
}

/** Graded items first, in their original relative order; nothing is discarded or mutated. */
export function orderGradedFirst<T>(items: readonly T[], graded: (item: T) => boolean): T[] {
	const first: T[] = [];
	const rest: T[] = [];
	for (const item of items) {
		if (graded(item)) {
			first.push(item);
		} else {
			rest.push(item);
		}
	}
	return [...first, ...rest];
}

/**
 * The candidates a selector may choose between: the named labels that ran, delivered and
 * rendered to something. Every other named label is returned in `dropped`.
 */
export function selectionPool(
	candidates: readonly CandidateRun[],
	labels: readonly string[],
): { pool: CandidateRun[]; dropped: string[] } {
	const wanted = new Set(labels);
	const pool: CandidateRun[] = [];
	const dropped: string[] = [];
	for (const candidate of candidates) {
		if (!wanted.has(candidate.label)) {
			continue;
		}
		if (candidate.ok && candidate.delivered && candidate.deliverableText.trim() !== "") {
			pool.push(candidate);
		} else {
			dropped.push(candidate.label);
		}
	}
	return { pool, dropped };
}

/**
 * The neutral stand-in after a selector failure: a delivered base output when the pool still
 * holds one, else the first candidate that delivered, else the first candidate offered.
 */
export function neutralFallback(
	candidates: readonly CandidateRun[],
	poolKind: PoolKind,
	baseLabel = DEFAULT_BASE_LABEL,
): CandidateRun {
	if (candidates.length === 0) {
		throw new Error("neutralFallback needs at least one candidate");
	}
	if (poolKind === "mixed") {
		const base = candidates.find((item) => item.delivered && item.label.startsWith(baseLabel));
		if (base !== undefined) {
			return base;
		}
	}
	return candidates.find((item) => item.delivered) ?? candidates[0];
}

/** Which label counts as the unmodified base harness's run. */
export interface TrivialOptions {
	baseLabel?: string;
}

/** The no-selector baseline: the delivered base if there is one, else the first delivered run. */
export function trivialSelection(candidates: readonly CandidateRun[], opts: TrivialOptions = {}): string {
	if (candidates.length === 0) {
		throw new Error("trivialSelection needs at least one candidate");
	}
	const baseLabel = opts.baseLabel ?? DEFAULT_BASE_LABEL;
	const base = candidates.find((item) => item.delivered && item.label.startsWith(baseLabel));
	const chosen = base ?? candidates.find((item) => item.delivered) ?? candidates[0];
	return chosen.label;
}

/**
 * Pick one candidate output blind. The selector sees anonymous ids only, and a selector failure
 * falls back to a neutral candidate instead of raising or naming an output nobody produced.
 */
export async function runSelection(args: RunSelectionArgs): Promise<SelectionResult> {
	const { bp, candidates, complete } = args;
	if (candidates.length === 0) {
		throw new Error("runSelection needs at least one candidate");
	}
	const poolKind = args.poolKind ?? "mixed";
	const baseLabel = args.baseLabel ?? DEFAULT_BASE_LABEL;
	const labels = args.labels ?? candidates.map((item) => item.label);
	const { pool, dropped } = selectionPool(candidates, labels);
	if (pool.length < 2) {
		return trivialResult(pool, candidates, baseLabel, dropped);
	}

	const draw = { taskId: args.taskId ?? "", k: pool.length, mode: args.mode ?? "select" };
	const mapping = assignIds(
		pool.map((item) => item.label),
		draw,
	);
	const budget = args.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
	const mission = buildSelectPrompt(bp, pool.length, poolKind);
	const promptSent = `${mission}\n${evidenceBlock(pool, mapping, budget)}`;

	try {
		const reply = await complete(promptSent, args.signal);
		const { choice, reason } = parseChoiceResponse(reply, Object.keys(mapping));
		return {
			choiceLabel: mapping[choice],
			anonChoice: choice,
			rationale: reason,
			fellBack: false,
			mapping,
			dropped,
			promptSent,
		};
	} catch (failure) {
		const chosen = neutralFallback(pool, poolKind, baseLabel);
		const inverted = invertAssignments(mapping);
		return {
			choiceLabel: chosen.label,
			anonChoice: inverted[chosen.label] ?? "",
			rationale: "",
			fellBack: true,
			error: `${messageOf(failure)}; fell back to a neutral candidate`,
			mapping,
			dropped,
			promptSent,
		};
	}
}

const TRIVIAL_WHY = "trivial pool: fewer than two candidates; delivered without a selector session";

/**
 * A pool too small to select between: deliver its single final without a selector session. An empty
 * pool means no run both succeeded and delivered, so the label is a stand-in from all candidates.
 */
function trivialResult(
	pool: readonly CandidateRun[],
	candidates: readonly CandidateRun[],
	baseLabel: string,
	dropped: string[],
): SelectionResult {
	const empty = pool.length === 0;
	const label = trivialSelection(empty ? candidates : pool, { baseLabel });
	return {
		choiceLabel: label,
		anonChoice: "A",
		rationale: TRIVIAL_WHY,
		fellBack: empty,
		error: empty ? "no candidate produced an artifact" : undefined,
		mapping: { A: label },
		dropped,
		promptSent: "",
	};
}

/** The selector's evidence: one anonymised block per candidate, within a per-candidate budget. */
function evidenceBlock(pool: readonly CandidateRun[], mapping: Record<string, string>, maxChars: number): string {
	const byLabel = new Map(pool.map((item) => [item.label, item]));
	const ids = Object.keys(mapping).sort();
	const budget = Math.max(MIN_CHARS_PER_CANDIDATE, Math.floor(maxChars / ids.length));
	const forTrajectory = Math.floor(budget / 3);
	const blocks = ids.map((id) => {
		const run = byLabel.get(mapping[id]);
		if (run === undefined) {
			return `[CANDIDATE ${id}]\n\n(this candidate produced nothing)`;
		}
		const how = clip(run.trajectory, forTrajectory);
		const text = clip(run.deliverableText, budget - forTrajectory);
		return `[CANDIDATE ${id}]\n\nHow it worked:\n\n${how}\n\nDeliverable:\n\n${text}`;
	});
	const head = `\n# YOUR EVIDENCE\n\nChoose exactly one of: ${ids.join(", ")}.`;
	return `${head}\n\n${blocks.join("\n\n")}\n`;
}

/** Keep the head of `text` within `limit`, saying how much was cut rather than cutting silently. */
function clip(text: string, limit: number): string {
	const body = text.trim();
	if (body === "") {
		return "(nothing recorded)";
	}
	if (body.length <= limit) {
		return body;
	}
	const cut = body.length - limit;
	return `${body.slice(0, limit)}\n\n[... ${cut} characters truncated for this comparison ...]`;
}

/** The message of a thrown value, which at this boundary may be anything the callback threw. */
function messageOf(failure: unknown): string {
	return failure instanceof Error ? failure.message : String(failure);
}
