// The goal loop itself: the `/goal` command, the review at every settle, and the state it persists.

import { randomUUID } from "node:crypto";
import type {
	AgentBeforeSettleEvent,
	BoundaryResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionBoundaryDraft,
} from "../../core/extensions/types.ts";
import { MAX_EVIDENCE_CHARS, progressKey, roundUserTexts, serializeEvidence } from "./evidence.ts";
import { askJudge, createModelJudge, type GoalJudge } from "./judge.ts";
import { buildContinuationMessage, buildJudgePrompt, buildKickoffMessage, MAX_OBJECTIVE } from "./prompts.ts";
import {
	describeGoal,
	GOAL_ENTRY_TYPE,
	type GoalEntryData,
	type GoalState,
	type GoalStatus,
	MAX_ROUNDS,
	MAX_STALLS,
	nextUpdatedAt,
	readGoalEntry,
	WAIT_LIMIT_MS,
} from "./state.ts";
import type { GoalVerdict } from "./verdict.ts";

export type GoalNotifyType = "info" | "warning" | "error";

export interface GoalExtensionOptions {
	/** Reviewer to ask for a verdict. Default: one completion on the session's current model. */
	judge?: GoalJudge;
	/** Extra notification sink next to the session UI, for hosts without one. */
	onNotify?: (message: string, type?: GoalNotifyType) => void;
	/** Rounds before the goal pauses for review. Default: {@link MAX_ROUNDS}. */
	maxRounds?: number;
	/** Rounds without progress before the goal pauses. Default: {@link MAX_STALLS}. */
	maxStalls?: number;
	/** Identity of this process. Default: a fresh UUID per process. */
	bootId?: string;
	/** Offer the reviewer a "wait" verdict for background work. Default: false. */
	allowWait?: boolean;
	/** Largest evidence text handed to the reviewer. Default: {@link MAX_EVIDENCE_CHARS}. */
	maxEvidenceChars?: number;
}

/** How a review ends the loop: the status it writes and what it records about the decision. */
interface SettleChange {
	status: GoalStatus;
	reason: string;
	verdict?: GoalVerdict;
	stalls?: number;
	pausedUntilMs?: number;
}

const USAGE = "Usage: /goal <objective> | pause | resume | clear";

const RESTART_REASON = "Session resumed in a new process — goal paused for review";

// A goal armed by an earlier process must not resume on its own, so the identity is per process.
// Created on first use: some runtimes forbid random values while a module loads.
let processBootId: string | undefined;

function boot(): string {
	if (processBootId === undefined) processBootId = randomUUID();
	return processBootId;
}

/** One session's goal: its state, the lock that serializes every change, and the loop's decisions. */
export class GoalController {
	private readonly pi: ExtensionAPI;
	private readonly options: GoalExtensionOptions;
	private readonly bootId: string;
	private state: GoalState | undefined;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(pi: ExtensionAPI, options: GoalExtensionOptions) {
		this.pi = pi;
		this.options = options;
		this.bootId = options.bootId ?? boot();
	}

	/** The objective of the active goal, or undefined when no goal is running. */
	getObjective(): string | undefined {
		return this.state?.status === "active" ? this.state.objective : undefined;
	}

	/** Rebuilds the goal from the session file, pausing one an earlier process left active. */
	async restore(ctx: ExtensionContext): Promise<void> {
		await this.lock(async () => {
			const entry = readGoalEntry(ctx.sessionManager.getBranch());
			this.state = entry?.kind === "state" ? entry.state : undefined;
			const state = this.state;
			if (state?.status !== "active" || state.bootId === this.bootId) return;
			this.write({ ...state, status: "paused", reason: RESTART_REASON, updatedAt: nextUpdatedAt(state) });
			this.notify(ctx, RESTART_REASON, "warning");
		});
	}

	/** Runs one `/goal` invocation. */
	async command(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const text = unquote(args.trim());
		await this.lock(() => this.dispatch(text, ctx));
	}

	private async dispatch(text: string, ctx: ExtensionCommandContext): Promise<void> {
		switch (text.toLowerCase()) {
			case "":
				this.notify(ctx, this.state ? `${describeGoal(this.state)}\n${USAGE}` : `No goal set. ${USAGE}`);
				return;
			case "pause":
				return this.pause(ctx);
			case "resume":
				return this.resume(ctx);
			case "off":
			case "clear":
			case "stop":
				return this.clear(ctx);
			default:
				return this.start(text, ctx);
		}
	}

	private start(objective: string, ctx: ExtensionCommandContext): void {
		if (objective.length > MAX_OBJECTIVE) {
			const message = `A goal objective is limited to ${MAX_OBJECTIVE} characters (got ${objective.length}).`;
			this.notify(ctx, message, "error");
			return;
		}
		// Control characters other than newline and tab would break the objective block's shape.
		if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(objective)) {
			this.notify(ctx, "A goal objective may not contain control characters.", "error");
			return;
		}
		const now = Date.now();
		this.write({
			objective,
			status: "active",
			bootId: this.bootId,
			rounds: 0,
			stalls: 0,
			startedAt: now,
			updatedAt: now,
		});
		this.send(buildKickoffMessage(objective));
		this.notify(ctx, `Goal active: ${objective.slice(0, 120)}`);
	}

	private pause(ctx: ExtensionCommandContext): void {
		const state = this.state;
		if (state?.status !== "active") {
			this.notify(ctx, "No active goal to pause.", "warning");
			return;
		}
		this.write({ ...state, status: "paused", reason: "Paused by the user", updatedAt: nextUpdatedAt(state) });
		this.notify(ctx, "Goal paused.");
	}

	private resume(ctx: ExtensionCommandContext): void {
		const state = this.state;
		if (state?.status !== "paused") {
			this.notify(ctx, "No paused goal to resume.", "warning");
			return;
		}
		// The resume continuation is the first round of the new budget.
		this.write({
			objective: state.objective,
			status: "active",
			bootId: this.bootId,
			rounds: 1,
			stalls: 0,
			startedAt: state.startedAt,
			updatedAt: nextUpdatedAt(state),
		});
		this.send(buildContinuationMessage(state.objective, ["The user resumed the goal."]));
		this.notify(ctx, "Goal resumed.");
	}

	private clear(ctx: ExtensionCommandContext): void {
		if (!this.state) {
			this.notify(ctx, "No goal is set.", "warning");
			return;
		}
		this.state = undefined;
		this.pi.appendEntry<GoalEntryData>(GOAL_ENTRY_TYPE, { kind: "cleared" });
		this.notify(ctx, "Goal cleared.");
	}

	/** Reviews the finished run and decides whether the session keeps working. */
	async beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<BoundaryResult | undefined> {
		const state = this.state;
		if (state?.status !== "active") return undefined;
		// An aborted or failed run is the user's or an error's decision, never the loop's to override.
		if (event.outcome !== "completed") return undefined;
		// A queued user message runs next; the goal does not jump the queue.
		if (event.context.pendingMessages.length > 0 || ctx.hasPendingMessages()) return undefined;
		// A goal of an earlier process is already paused here: `restore` pauses it before anything can run.
		const maxRounds = this.options.maxRounds ?? MAX_ROUNDS;
		if (state.rounds >= maxRounds) {
			const reason = `Goal reached maximum rounds (${maxRounds})`;
			return this.settleLocked(state, { status: "paused", reason }, event, ctx);
		}
		const messages = event.context.llmMessages;
		const users = roundUserTexts(messages);
		const allowWait = this.options.allowWait === true;
		let verdict: GoalVerdict;
		try {
			// The reviewer runs outside the lock: a `/goal pause` must not wait for a model call.
			const judge = this.options.judge ?? createModelJudge(ctx);
			const prompt = buildJudgePrompt({
				objective: state.objective,
				evidence: serializeEvidence(messages, this.options.maxEvidenceChars ?? MAX_EVIDENCE_CHARS),
				userMessages: users,
				allowWait,
			});
			verdict = await askJudge(judge, prompt, { allowPaused: users !== undefined, allowWait });
		} catch (error) {
			const reason = `The goal stopped after an error: ${error instanceof Error ? error.message : String(error)}`;
			return this.settleLocked(state, { status: "paused", reason }, event, ctx);
		}
		return await this.lock(async () => {
			// A pause, a clear or a user message while the reviewer ran invalidates its answer.
			if (this.state !== state || ctx.hasPendingMessages()) return undefined;
			return this.apply(state, verdict, progressKey(messages), event, ctx);
		});
	}

	private apply(
		state: GoalState,
		verdict: GoalVerdict,
		key: string,
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): BoundaryResult {
		switch (verdict.verdict) {
			case "done":
				return this.settle(state, { status: "done", reason: verdict.reason, verdict }, event, ctx);
			case "blocked":
				return this.settle(state, { status: "blocked", reason: verdict.reason, verdict }, event, ctx);
			case "paused":
				return this.settle(state, { status: "paused", reason: verdict.reason, verdict }, event, ctx);
			case "wait": {
				// Pi has no timer that could wake a settled session, so waiting parks the goal for the user.
				const reason = `Waiting on background work: ${verdict.reason}`;
				const pausedUntilMs = Date.now() + WAIT_LIMIT_MS;
				return this.settle(state, { status: "paused", reason, verdict, pausedUntilMs }, event, ctx);
			}
			case "continue":
				return this.continueGoal(state, verdict, key, event, ctx);
		}
	}

	private continueGoal(
		state: GoalState,
		verdict: GoalVerdict,
		key: string,
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): BoundaryResult {
		const stalled = sameReason(state.lastVerdict?.reason, verdict.reason) || key === state.lastProgressKey;
		const stalls = stalled ? state.stalls + 1 : 0;
		if (stalls >= (this.options.maxStalls ?? MAX_STALLS)) {
			const reason = `Not making progress: ${verdict.reason}`;
			return this.settle(state, { status: "paused", reason, verdict, stalls }, event, ctx);
		}
		const next: GoalState = {
			...state,
			rounds: state.rounds + 1,
			stalls,
			lastVerdict: verdict,
			lastProgressKey: key,
			reason: verdict.reason,
			updatedAt: nextUpdatedAt(state),
		};
		this.state = next;
		const feedback = [
			`Reason the goal is not met yet: ${verdict.reason}`,
			verdict.next_step === undefined ? undefined : `Suggested next step: ${verdict.next_step}`,
		];
		return {
			entries: [
				...event.entries,
				goalDraft(next),
				{
					type: "custom_message",
					customType: GOAL_ENTRY_TYPE,
					content: buildContinuationMessage(state.objective, feedback),
					display: false,
				},
			],
			continue: true,
		};
	}

	private settleLocked(
		state: GoalState,
		change: SettleChange,
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<BoundaryResult | undefined> {
		return this.lock(async () => (this.state === state ? this.settle(state, change, event, ctx) : undefined));
	}

	/** Ends the loop: the new status is committed with the boundary, and nothing continues. */
	private settle(
		state: GoalState,
		change: SettleChange,
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): BoundaryResult {
		const next: GoalState = {
			...state,
			status: change.status,
			reason: change.reason,
			stalls: change.stalls ?? state.stalls,
			updatedAt: nextUpdatedAt(state),
		};
		if (change.verdict) next.lastVerdict = change.verdict;
		if (change.pausedUntilMs !== undefined) next.pausedUntilMs = change.pausedUntilMs;
		this.state = next;
		this.notify(ctx, describeGoal(next), change.status === "done" ? "info" : "warning");
		return { entries: [...event.entries, goalDraft(next)], continue: false };
	}

	/** Persists state written outside a boundary; inside one the entry travels with the boundary. */
	private write(state: GoalState): void {
		this.state = state;
		this.pi.appendEntry<GoalEntryData>(GOAL_ENTRY_TYPE, { kind: "state", state });
	}

	private send(content: string): void {
		this.pi.sendMessage({ customType: GOAL_ENTRY_TYPE, content, display: false }, { triggerTurn: true });
	}

	private notify(ctx: ExtensionContext, message: string, type: GoalNotifyType = "info"): void {
		if (ctx.hasUI) ctx.ui.notify(message, type);
		this.options.onNotify?.(message, type);
	}

	// Commands and the boundary must never step the same goal at once: a command wins or waits, never both.
	// The queue itself never rejects, so a failing task cannot stall the ones behind it.
	private lock<T>(task: () => Promise<T>): Promise<T> {
		const run = this.queue.then(task);
		this.queue = run.catch(() => undefined);
		return run;
	}
}

function goalDraft(state: GoalState): SessionBoundaryDraft {
	return { type: "custom", customType: GOAL_ENTRY_TYPE, data: { kind: "state", state } satisfies GoalEntryData };
}

function sameReason(previous: string | undefined, next: string): boolean {
	const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
	return previous !== undefined && normalize(previous) === normalize(next);
}

// `/goal "Ship the release"` and `/goal Ship the release` set the same objective.
function unquote(text: string): string {
	const quoted = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(text);
	if (!quoted) return text;
	const pairs: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" };
	return pairs[quoted[1] ?? ""] === quoted[3] ? (quoted[2] ?? "").trim() : text;
}
