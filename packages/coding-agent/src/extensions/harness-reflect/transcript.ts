/** Pure transcript pairing, sanitization, contrastive diff, and friction heuristics. */

import type { FrictionPoint, TimelineItem, ToolExecutionRecord } from "./types.ts";

export interface SessionEntryLike {
	type: string;
	timestamp?: string | number;
	message?: {
		role: string;
		content?: unknown;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
		timestamp?: number;
		durationMs?: number;
	};
}

export interface FrictionThresholds {
	minErrors: number;
	minRetryStreak: number;
	spillChars: number;
	minSpills: number;
}

export const DEFAULT_FRICTION_THRESHOLDS: FrictionThresholds = {
	minErrors: 2,
	minRetryStreak: 2,
	spillChars: 20_000,
	minSpills: 2,
};

const CORRECTION_RE =
	/(^|\b)(no,|that's wrong|thats wrong|stop doing|don't do that|instead of|wrong (file|approach|command)|revert that)/i;

const STOP_WORDS = new Set([
	"that",
	"this",
	"with",
	"from",
	"have",
	"were",
	"they",
	"them",
	"then",
	"than",
	"what",
	"when",
	"your",
	"please",
	"should",
	"would",
	"could",
	"there",
	"their",
	"about",
	"wrong",
	"revert",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

export function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*(\x07|\x1b\\)/g, "");
}

/** First-line summary safe to persist into skills: ANSI, markdown, and HTML syntax removed. */
export function sanitizeErrorSnippet(error: string, maxChars = 180): string {
	const clean = stripAnsi(error);
	const firstLine = clean
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!firstLine) return "Execution failed";
	return firstLine
		.replace(/<[^>]{0,120}>/g, "")
		.replace(/[<>`]/g, "")
		.replace(/\]\([^)]*\)/g, "]")
		.replace(/^[#>*+=~\-\s]+/, "")
		.trim()
		.slice(0, maxChars);
}

function entryTimestamp(entry: SessionEntryLike): number | undefined {
	const ts = entry.message?.timestamp;
	if (typeof ts === "number" && Number.isFinite(ts)) return ts;
	if (typeof entry.timestamp === "number") return entry.timestamp;
	if (typeof entry.timestamp === "string") {
		const parsed = Date.parse(entry.timestamp);
		return Number.isNaN(parsed) ? undefined : parsed;
	}
	return undefined;
}

/** Convert Pi session message entries into a plain JSON-compatible timeline. */
export function eventsFromSessionBranch(branch: readonly SessionEntryLike[]): TimelineItem[] {
	const events: TimelineItem[] = [];
	for (const entry of branch) {
		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		const ts = entryTimestamp(entry);
		if (msg.role === "user") {
			const text = textOfContent(msg.content).trim();
			if (text) events.push({ type: "user_message", content: text, timestamp: ts });
		} else if (msg.role === "assistant") {
			pushAssistantBlocks(events, msg.content, ts);
		} else if (msg.role === "toolResult") {
			events.push({
				type: "tool_result",
				toolName: typeof msg.toolName === "string" ? msg.toolName : "unknown",
				toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : "",
				content: textOfContent(msg.content),
				isError: msg.isError === true,
				durationMs: msg.durationMs,
				timestamp: ts,
			});
		}
	}
	return events;
}

function pushAssistantBlocks(events: TimelineItem[], content: unknown, ts: number | undefined): void {
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "toolCall" && typeof block.name === "string" && typeof block.id === "string") {
			events.push({
				type: "tool_call",
				toolName: block.name,
				toolCallId: block.id,
				input: isRecord(block.arguments) ? block.arguments : {},
				timestamp: ts,
			});
		} else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			events.push({ type: "assistant_thought", content: block.text.trim().slice(0, 2000), timestamp: ts });
		}
	}
}

/** Pair assistant toolCall blocks with their following toolResult messages by id. */
export function pairToolRecords(events: readonly TimelineItem[]): ToolExecutionRecord[] {
	const pending = new Map<string, { toolName: string; input: Record<string, unknown>; timestamp: number }>();
	const records: ToolExecutionRecord[] = [];
	for (const ev of events) {
		if (ev.type === "tool_call") {
			pending.set(ev.toolCallId, { toolName: ev.toolName, input: ev.input, timestamp: ev.timestamp ?? 0 });
		} else if (ev.type === "tool_result") {
			const call = pending.get(ev.toolCallId);
			records.push({
				toolName: call?.toolName ?? ev.toolName,
				input: call?.input ?? {},
				outputPreview: ev.content.slice(0, 600),
				isError: ev.isError,
				durationMs: ev.durationMs,
				timestamp: ev.timestamp ?? call?.timestamp ?? 0,
			});
		}
	}
	return records;
}

function renderValue(value: unknown): string {
	const text = value === undefined ? "undefined" : JSON.stringify(value);
	const clean = text ?? String(value);
	return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

/** Top-level argument diff between a failing call and a later succeeding call. */
export function diffInputs(failed: Record<string, unknown>, succeeded: Record<string, unknown>): string {
	const keys = [...new Set([...Object.keys(failed), ...Object.keys(succeeded)])].sort();
	const lines: string[] = [];
	for (const key of keys) {
		const before = JSON.stringify(failed[key]);
		const after = JSON.stringify(succeeded[key]);
		if (before === after) continue;
		lines.push(`- ${key}: ${renderValue(failed[key])}`);
		lines.push(`+ ${key}: ${renderValue(succeeded[key])}`);
	}
	return lines.join("\n");
}

/** Contrast between the last failure and the first later success of the same tool. */
export function contrastForTool(events: readonly TimelineItem[], toolName: string): string {
	const calls = new Map<string, Record<string, unknown>>();
	let lastFail: Record<string, unknown> | undefined;
	let lastFailErrors: string[] = [];
	const errors: string[] = [];
	for (const ev of events) {
		if (ev.type === "tool_call" && ev.toolName === toolName) {
			calls.set(ev.toolCallId, ev.input);
		} else if (ev.type === "tool_result" && ev.toolName === toolName) {
			const input = calls.get(ev.toolCallId) ?? {};
			if (ev.isError) {
				errors.push(ev.content);
				if (lastFail === undefined) lastFail = input;
				lastFailErrors = errors.slice(-3);
			} else if (lastFail) {
				const diff = diffInputs(lastFail, input);
				if (diff) {
					return [
						"What changed when it worked:",
						diff,
						"Earlier failing error summaries:",
						...lastFailErrors.map((e) => `- ${sanitizeErrorSnippet(e)}`),
					].join("\n");
				}
				lastFail = undefined;
			}
		}
	}
	return lastFailErrors.length
		? `Earlier failing errors:\n- ${lastFailErrors.map(sanitizeErrorSnippet).join("\n- ")}`
		: "";
}

function normalizeCommand(command: unknown): string {
	return typeof command === "string" ? command.replace(/\s+/g, " ").trim() : "";
}

function corroboratedByPrior(content: string, priorContext: string): boolean {
	if (!priorContext) return false;
	const lower = content.toLowerCase();
	const words = lower.split(/[^a-z0-9_./-]+/).filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
	return words.some((w) => priorContext.includes(w));
}

function deriveUserCorrections(events: readonly TimelineItem[]): FrictionPoint | undefined {
	let segmentHadError = false;
	let priorContext = "";
	let priorAgentActivity = 0;
	const corrections: string[] = [];
	for (const ev of events) {
		if (ev.type === "user_message") {
			const text = ev.content.trim();
			if (
				priorAgentActivity > 0 &&
				CORRECTION_RE.test(text) &&
				(segmentHadError || corroboratedByPrior(text, priorContext))
			) {
				corrections.push(sanitizeErrorSnippet(text, 160));
			}
			segmentHadError = false;
		} else {
			priorAgentActivity++;
			if (ev.type === "tool_result" && ev.isError) segmentHadError = true;
			const piece =
				ev.type === "tool_call"
					? `${ev.toolName} ${JSON.stringify(ev.input)}`
					: ev.type === "tool_result" || ev.type === "assistant_thought"
						? ev.content
						: "";
			priorContext = `${priorContext} ${piece}`.toLowerCase().slice(-8000);
		}
	}
	if (corrections.length === 0) return undefined;
	return {
		type: "user_correction",
		description: `User corrected the agent's approach ${corrections.length} time(s)`,
		frequency: corrections.length,
		sampleErrors: corrections.slice(0, 3),
	};
}

function deriveRetryStreaks(records: readonly ToolExecutionRecord[], minStreak: number): FrictionPoint | undefined {
	let currentCmd = "";
	let streak: ToolExecutionRecord[] = [];
	const bestByCmd = new Map<string, ToolExecutionRecord[]>();
	for (const r of records) {
		if (r.toolName !== "bash") continue;
		const cmd = normalizeCommand(r.input.command);
		if (r.isError && cmd && cmd === currentCmd) {
			streak.push(r);
		} else {
			streak = r.isError && cmd ? [r] : [];
			currentCmd = r.isError ? cmd : "";
		}
		if (streak.length >= minStreak && streak.length > (bestByCmd.get(cmd)?.length ?? 0)) {
			bestByCmd.set(cmd, [...streak]);
		}
	}
	let topCmd = "";
	let top: ToolExecutionRecord[] = [];
	for (const [cmd, items] of bestByCmd) {
		if (items.length > top.length) {
			top = items;
			topCmd = cmd;
		}
	}
	if (top.length === 0) return undefined;
	return {
		type: "repetitive_retries",
		toolName: "bash",
		description: `Identical bash command failed ${top.length} times in a row: ${topCmd.slice(0, 100)}`,
		frequency: top.length,
		sampleErrors: [...new Set(top.map((r) => sanitizeErrorSnippet(r.outputPreview)))].slice(0, 3),
	};
}

/** Detect recurring friction from paired timeline events. */
export function deriveFriction(
	events: readonly TimelineItem[],
	thresholds: Partial<FrictionThresholds> = {},
): FrictionPoint[] {
	const limits = { ...DEFAULT_FRICTION_THRESHOLDS, ...thresholds };
	const records = pairToolRecords(events);
	const frictions: FrictionPoint[] = [];
	const errorsByTool = new Map<string, string[]>();
	for (const r of records) {
		if (!r.isError) continue;
		const list = errorsByTool.get(r.toolName) ?? [];
		list.push(r.outputPreview);
		errorsByTool.set(r.toolName, list);
	}
	for (const [tool, errors] of errorsByTool) {
		if (errors.length < limits.minErrors) continue;
		frictions.push({
			type: "tool_error_loop",
			toolName: tool,
			description: `Tool "${tool}" failed ${errors.length} times in this session`,
			frequency: errors.length,
			sampleErrors: [...new Set(errors.map((e) => sanitizeErrorSnippet(e)))].slice(0, 3),
		});
	}
	const retries = deriveRetryStreaks(records, limits.minRetryStreak);
	if (retries) frictions.push(retries);
	const bigOutputs = events.filter(
		(ev): ev is Extract<TimelineItem, { type: "tool_result" }> =>
			ev.type === "tool_result" && ev.content.length > limits.spillChars,
	);
	if (bigOutputs.length >= limits.minSpills) {
		frictions.push({
			type: "context_spill",
			description: `${bigOutputs.length} tool outputs exceeded ${limits.spillChars} characters and flooded context`,
			frequency: bigOutputs.length,
			sampleErrors: bigOutputs
				.slice(0, 3)
				.map((ev) => `${ev.type === "tool_result" ? ev.toolName : "tool"}: ${ev.content.length} chars`),
		});
	}
	const correction = deriveUserCorrections(events);
	if (correction) frictions.push(correction);
	return frictions;
}

/** Analyze a plain timeline into friction points plus aggregate tool stats. */
export function analyzeTranscriptEvents(events: TimelineItem[]): {
	friction: FrictionPoint[];
	toolStats: { calls: number; errors: number };
} {
	const records = pairToolRecords(events);
	return {
		friction: deriveFriction(events),
		toolStats: {
			calls: records.length,
			errors: records.filter((r) => r.isError).length,
		},
	};
}
