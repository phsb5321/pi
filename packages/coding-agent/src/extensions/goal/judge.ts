// Asking the reviewer for a verdict: the default reviewer (the session's own model) and the retry rule
// that keeps an unusable reply from ever counting as "done".

import type { ExtensionContext } from "../../core/extensions/types.ts";
import { type GoalVerdict, type ParseVerdictOptions, parseGoalVerdict } from "./verdict.ts";

/** Runs one reviewer prompt and returns its raw reply. */
export type GoalJudge = (prompt: string) => Promise<string>;

/** The verdict used when the reviewer's reply cannot be parsed twice in a row. */
export const INVALID_VERDICT_REASON = "Reviewer returned an invalid verdict; continue and show concrete evidence";

/**
 * Asks the reviewer, and once more when the first reply is unusable. Two unusable replies become a
 * "continue": the loop then stops on the stall cap instead of calling an unreviewed goal done.
 */
export async function askJudge(judge: GoalJudge, prompt: string, options: ParseVerdictOptions): Promise<GoalVerdict> {
	const first = parseGoalVerdict(await judge(prompt), options);
	if (first) return first;
	const second = parseGoalVerdict(await judge(prompt), options);
	return second ?? { verdict: "continue", reason: INVALID_VERDICT_REASON };
}

/**
 * The default reviewer: one completion on the session's current model, outside the agent loop, with no
 * tools. Throws when no model or credentials are configured, which pauses the goal instead of spinning.
 */
export function createModelJudge(ctx: ExtensionContext): GoalJudge {
	return async (prompt: string) => {
		const model = ctx.model;
		if (!model) throw new Error("the goal reviewer is unavailable: no model is selected");
		const context = { messages: [{ role: "user" as const, content: prompt, timestamp: Date.now() }] };
		// A one-off request: no prompt cache entry, and no tools for the reviewer to call.
		const stream = ctx.modelRegistry.streamSimple(model, context, { cacheRetention: "none", signal: ctx.signal });
		const response = await stream.result();
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			throw new Error(`the goal reviewer is unavailable: ${response.errorMessage ?? response.stopReason}`);
		}
		const parts = response.content.map((block) => (block.type === "text" ? block.text : ""));
		return parts.join("\n").trim();
	};
}
