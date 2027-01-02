/**
 * The proposer loop and the three-way compose merge: ask a model for a harness tree, feed every
 * validation problem back verbatim, and fall back to the unmodified base rather than adopting a
 * tree that did not validate.
 *
 * Ported from Google Research's Harness² (`harness2/core/proposer.py` and the validate/retry
 * contract of `BenchmarkAdapter.validate_tree`). Copyright 2026 Google LLC, licensed under the
 * Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Adapted for Pi:
 * Harness² harvests the edited directory from the session's workspace, while here the tree
 * travels in the reply as file envelopes, so a parse failure is one more validation problem.
 */

import type { BenchPrompts } from "./bench-prompts.ts";
import { type HarnessTree, parseFileEnvelopes } from "./parse.ts";
import { buildProposePrompt } from "./prompts.ts";

/** Everything `proposeHarnessTree` needs. `complete` is the only thing that talks to a model. */
export interface ProposeHarnessTreeArgs {
	bp: BenchPrompts;
	baseTree: HarnessTree;
	trajectories: readonly { anonId: string; text: string }[];
	complete: (prompt: string) => Promise<string>;
	validateTree: (tree: HarnessTree) => string[];
	maxAttempts?: number;
	surfaceTable?: string;
}

/** One attempt's outcome, kept so a caller can show why a proposal was rejected. */
export interface ProposeAttempt {
	attempt: number;
	errors: string[];
}

/** What the proposer loop produced. `fellBack` means the tree is the unmodified base. */
export interface ProposeHarnessTreeResult {
	tree: HarnessTree;
	attempts: number;
	validationErrors: string[];
	fellBack: boolean;
	history: ProposeAttempt[];
}

/** What a three-way compose produced, and the paths it could not decide. */
export interface ComposeResult {
	merged: HarnessTree;
	conflicts: string[];
}

const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * Ask for an improved harness tree, retrying with the previous attempt's problems verbatim.
 * After the last attempt the base tree is returned unchanged: a half-valid proposal is never
 * adopted, and a proposer failure never ends the run.
 */
export async function proposeHarnessTree(args: ProposeHarnessTreeArgs): Promise<ProposeHarnessTreeResult> {
	const { bp, baseTree, trajectories, complete, validateTree } = args;
	const maxAttempts = Math.max(1, args.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
	const history: ProposeAttempt[] = [];
	let priorProblems: string[] = [];

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const prompt = buildProposePrompt({
			bp,
			baseTree,
			trajectories,
			surfaceTable: args.surfaceTable,
			priorProblems,
		});
		const proposed = await readTree(prompt, complete);
		if (proposed.kind === "failed") {
			priorProblems = proposed.errors;
			history.push({ attempt, errors: proposed.errors });
			continue;
		}
		const errors = validateTree(proposed.tree);
		history.push({ attempt, errors });
		if (errors.length === 0) {
			return { tree: proposed.tree, attempts: attempt, validationErrors: [], fellBack: false, history };
		}
		priorProblems = errors;
	}

	return {
		tree: { ...baseTree },
		attempts: maxAttempts,
		validationErrors: priorProblems,
		fellBack: true,
		history,
	};
}

/** One proposer call: the tree it returned, or the problems that stopped it from returning one. */
async function readTree(
	prompt: string,
	complete: (prompt: string) => Promise<string>,
): Promise<{ kind: "tree"; tree: HarnessTree } | { kind: "failed"; errors: string[] }> {
	try {
		return { kind: "tree", tree: parseFileEnvelopes(await complete(prompt)) };
	} catch (failure) {
		// A thrown value at this boundary is whatever the callback or the parser threw.
		const message = failure instanceof Error ? failure.message : String(failure);
		return { kind: "failed", errors: [message] };
	}
}

/**
 * Merge two candidate harness trees onto the base they were both built from.
 *
 * A path only one side changed takes that side's state, an edit and a deletion both counting as
 * a change, so a deletion wins over an untouched file. A path both sides changed the same way
 * takes that shared state. A path both sides changed differently keeps the BASE state -- the
 * unmodified file, or absence when the path is new on both sides -- and is listed in
 * `conflicts` for the caller or the compose prompt to resolve.
 */
export function composeHarnessTrees(base: HarnessTree, a: HarnessTree, b: HarnessTree): ComposeResult {
	const merged: HarnessTree = {};
	const conflicts: string[] = [];
	const names = [...Object.keys(base), ...Object.keys(a), ...Object.keys(b)];
	for (const path of [...new Set(names)].sort()) {
		const resolved = resolvePath(base[path], a[path], b[path]);
		if (resolved.kind === "conflict") {
			conflicts.push(path);
		}
		if (resolved.content !== undefined) {
			merged[path] = resolved.content;
		}
	}
	return { merged, conflicts };
}

/** One path's merged state: `undefined` content means the path is absent from the merge. */
function resolvePath(
	base: string | undefined,
	a: string | undefined,
	b: string | undefined,
): { kind: "merged" | "conflict"; content: string | undefined } {
	if (a === b) {
		return { kind: "merged", content: a };
	}
	if (a === base) {
		return { kind: "merged", content: b };
	}
	if (b === base) {
		return { kind: "merged", content: a };
	}
	return { kind: "conflict", content: base };
}
