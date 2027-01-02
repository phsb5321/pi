/**
 * The public surface of the Harness² selection and proposal port: prompt packs, blind selection
 * and the candidate-tree composer. Pure modules -- nothing here reads a file, spawns a process
 * or calls a model; the single model call in each stage is an injected `complete` callback.
 */

export {
	assertAnswerFreePrompts,
	type BenchPrompts,
	deliverableWordOf,
	domainWordOf,
	FORBIDDEN_PROMPT_WORDS,
	validateBenchPrompts,
} from "./bench-prompts.ts";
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
export {
	type AnonTrajectory,
	buildProbeComposePrompt,
	buildProposePrompt,
	buildSelectPrompt,
	type CandidateTree,
	type PoolKind,
	type ProbeComposePromptArgs,
	type ProposePromptArgs,
	renderTree,
} from "./prompts.ts";
export {
	type ComposeResult,
	composeHarnessTrees,
	type ProposeAttempt,
	type ProposeHarnessTreeArgs,
	type ProposeHarnessTreeResult,
	proposeHarnessTree,
} from "./propose.ts";
export {
	type AssignIdsOptions,
	anonId,
	assignIds,
	type CandidateRun,
	invertAssignments,
	neutralFallback,
	orderGradedFirst,
	type RunSelectionArgs,
	runSelection,
	type SelectionResult,
	selectionPool,
	type TrivialOptions,
	trivialSelection,
} from "./select.ts";
