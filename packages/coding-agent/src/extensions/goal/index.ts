/**
 * The persistent goal loop as an extension. `/goal <objective>` arms a goal; after every run a reviewer
 * checks the conversation against the objective and either lets the session settle or asks for one more
 * round. Nothing runs until the user starts a goal: without one, every handler returns immediately.
 *
 * The objective is user data, never instruction: it travels inside `<untrusted_objective>` blocks with
 * its markup escaped, and the reviewer is told to treat the conversation and the objective as data.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { GoalController, type GoalExtensionOptions } from "./controller.ts";
import { buildReminderSection } from "./prompts.ts";
import { GOAL_ENTRY_TYPE } from "./state.ts";

export function createGoalExtension(options: GoalExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		const controller = new GoalController(pi, options);
		pi.registerCommand(GOAL_ENTRY_TYPE, {
			description: "keep working until an objective is met [pause|resume|clear]",
			handler: (args, ctx) => controller.command(args, ctx),
		});
		pi.on("session_start", (_event, ctx) => controller.restore(ctx));
		pi.on("agent_before_settle", (event, ctx) => controller.beforeSettle(event, ctx));
		pi.on("before_agent_start", (event) => {
			const objective = controller.getObjective();
			const { sections } = event.systemPromptOptions;
			if (objective === undefined) delete sections[GOAL_ENTRY_TYPE];
			else sections[GOAL_ENTRY_TYPE] = buildReminderSection(objective);
		});
	};
}

export default createGoalExtension();

export type { GoalExtensionOptions, GoalNotifyType } from "./controller.ts";
export { MAX_EVIDENCE_CHARS, progressKey, roundUserTexts, serializeEvidence } from "./evidence.ts";
export { createModelJudge, type GoalJudge, INVALID_VERDICT_REASON } from "./judge.ts";
export {
	buildContinuationMessage,
	buildJudgePrompt,
	buildKickoffMessage,
	buildReminderSection,
	escapeObjectiveTags,
	MAX_OBJECTIVE,
} from "./prompts.ts";
export {
	GOAL_ENTRY_TYPE,
	type GoalEntryData,
	type GoalState,
	type GoalStatus,
	isValidGoalState,
	MAX_ROUNDS,
	MAX_STALLS,
	readGoalEntry,
	WAIT_LIMIT_MS,
} from "./state.ts";
export { type GoalVerdict, type GoalVerdictKind, parseGoalVerdict } from "./verdict.ts";
