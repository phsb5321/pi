// The goal a session is working on: its stored shape, its limits, and how it is read back from a session file.

import type { SessionEntry } from "../../core/session-manager.ts";
import type { GoalVerdict } from "./verdict.ts";

/** Custom entry type under which the goal is persisted in the session file. */
export const GOAL_ENTRY_TYPE = "goal";

/** Rounds a goal may run before it pauses for review. */
export const MAX_ROUNDS = 50;

/** Rounds without progress a goal may run before it pauses. */
export const MAX_STALLS = 3;

/** How long a goal waiting on background work stays paused before the user is expected to resume it. */
export const WAIT_LIMIT_MS = 30 * 60 * 1_000;

export type GoalStatus = "active" | "paused" | "done" | "blocked";

export interface GoalState {
	objective: string;
	status: GoalStatus;
	/** The process that armed the goal. A goal from an earlier process comes back paused. */
	bootId: string;
	rounds: number;
	stalls: number;
	startedAt: number;
	updatedAt: number;
	lastVerdict?: GoalVerdict;
	/** Fingerprint of the conversation at the last review, used to tell a stalled round from a working one. */
	lastProgressKey?: string;
	/** Set when a "wait" verdict parked the goal: nothing runs again before the user resumes it. */
	pausedUntilMs?: number;
	reason?: string;
}

/**
 * What one goal entry holds. Clearing writes its own member instead of a status, so a cleared goal is
 * not reported as achieved.
 */
export type GoalEntryData = { kind: "state"; state: GoalState } | { kind: "cleared" };

/** The goal entry written last on this branch, or undefined when the session has none. */
export function readGoalEntry(entries: readonly SessionEntry[]): GoalEntryData | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) continue;
		const data = entry.data;
		if (isGoalEntryData(data)) return data;
	}
	return undefined;
}

// Whether a value read from a session file is a goal entry this version understands.
function isGoalEntryData(value: unknown): value is GoalEntryData {
	// Session files are a trust boundary: an entry may come from another version or a hand edit.
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { kind?: unknown; state?: unknown };
	if (candidate.kind === "cleared") return true;
	return candidate.kind === "state" && isValidGoalState(candidate.state);
}

/** Whether a value read from a session file is a usable goal state. */
export function isValidGoalState(value: unknown): value is GoalState {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.objective !== "string" || candidate.objective === "") return false;
	if (typeof candidate.bootId !== "string" || candidate.bootId === "") return false;
	if (!isStatus(candidate.status)) return false;
	return (
		isCount(candidate.rounds) &&
		isCount(candidate.stalls) &&
		isCount(candidate.startedAt) &&
		isCount(candidate.updatedAt)
	);
}

function isStatus(value: unknown): value is GoalStatus {
	return value === "active" || value === "paused" || value === "done" || value === "blocked";
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Keeps the stored revision increasing even when two writes land in the same millisecond. */
export function nextUpdatedAt(state: GoalState): number {
	return Math.max(Date.now(), state.updatedAt + 1);
}

/** Short status of a goal, for `/goal` without arguments and for notifications. */
export function describeGoal(state: GoalState): string {
	const headline = `Goal ${state.status}: ${oneLine(state.objective, 120)}`;
	const counters = `rounds ${state.rounds}, stalls ${state.stalls}`;
	const reason = state.reason ?? state.lastVerdict?.reason;
	return reason ? `${headline}\n${counters}\n${reason}` : `${headline}\n${counters}`;
}

// Collapses whitespace and cuts to `length` characters, marking the cut.
function oneLine(text: string, length: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}
