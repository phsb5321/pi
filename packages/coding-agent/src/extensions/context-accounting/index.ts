/**
 * Context accounting extension (OpenCode-inspired).
 *
 * Provides deterministic heuristic token accounting for session context, a
 * `/context` command to inspect usage on demand, and an opt-in
 * `--context-accounting` advisory appended to the system prompt when usage
 * crosses a soft threshold. Token numbers are estimates, not exact tokenizer
 * counts.
 */

import type { ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";

export const SOFT_THRESHOLD_PERCENT = 70;
export const HARD_THRESHOLD_PERCENT = 85;
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const IMAGE_BLOCK_TOKEN_ESTIMATE = 1_500;

export interface ContextAccountingOptions {
	/** Context window size in tokens used when the model does not report one. */
	contextWindow?: number;
	/** Soft usage threshold percentage for the prompt advisory. Default: 70. */
	softThreshold?: number;
}

export interface ContextUsageMessage {
	role: string;
	content?: unknown;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
}

export interface ContextUsageSummary {
	estimatedTokens: number;
	contextWindow: number;
	percentUsed: number;
	remainingTokens: number;
	byRole: {
		user: number;
		assistant: number;
		toolResult: number;
		other: number;
	};
	aboveSoftThreshold: boolean;
	aboveHardThreshold: boolean;
}

/**
 * Estimate tokens from text, a content block array, or a single content block.
 * Heuristic: ceil(characters / 4) per text chunk plus 1,500 tokens per image
 * block. This is a deterministic estimate, never an exact tokenizer count.
 */
export function estimateTokens(textOrContent: unknown): number {
	if (textOrContent === null || textOrContent === undefined) return 0;
	if (typeof textOrContent === "string") {
		return Math.ceil(textOrContent.length / 4);
	}
	if (Array.isArray(textOrContent)) {
		let total = 0;
		for (const block of textOrContent) {
			if (block !== null && typeof block === "object" && (block as { type?: unknown }).type === "image") {
				total += IMAGE_BLOCK_TOKEN_ESTIMATE;
			} else {
				total += estimateTokens(block);
			}
		}
		return total;
	}
	if (typeof textOrContent === "object") {
		const block = textOrContent as { type?: unknown; text?: unknown };
		if (typeof block.text === "string" && (block.type === "text" || block.type === undefined)) {
			return estimateTokens(block.text);
		}
		const serialized = JSON.stringify(textOrContent);
		return serialized ? Math.ceil(serialized.length / 4) : 0;
	}
	return Math.ceil(String(textOrContent).length / 4);
}

/** Summarize estimated token usage across messages and attribute it by role. */
export function summarizeContextUsage(messages: ContextUsageMessage[], contextWindow: number): ContextUsageSummary {
	const byRole = { user: 0, assistant: 0, toolResult: 0, other: 0 };
	let estimatedTokens = 0;

	for (const message of messages ?? []) {
		const tokens = estimateTokens(message?.content);
		estimatedTokens += tokens;
		if (message?.role === "user") {
			byRole.user += tokens;
		} else if (message?.role === "assistant") {
			byRole.assistant += tokens;
		} else if (message?.role === "toolResult") {
			byRole.toolResult += tokens;
		} else {
			byRole.other += tokens;
		}
	}

	const percentUsed =
		contextWindow > 0
			? Math.min(10_000, Math.max(0, (estimatedTokens / contextWindow) * 100))
			: estimatedTokens > 0
				? 10_000
				: 0;

	return {
		estimatedTokens,
		contextWindow,
		percentUsed,
		remainingTokens: Math.max(0, contextWindow - estimatedTokens),
		byRole,
		aboveSoftThreshold: percentUsed >= SOFT_THRESHOLD_PERCENT,
		aboveHardThreshold: percentUsed >= HARD_THRESHOLD_PERCENT,
	};
}

function isMessageLike(value: unknown): value is ContextUsageMessage {
	return Boolean(value) && typeof value === "object" && typeof (value as { role?: unknown }).role === "string";
}

/** Extract messages from session branch entries or bare message objects. */
function extractBranchMessages(entries: unknown): ContextUsageMessage[] {
	if (!Array.isArray(entries)) return [];
	const messages: ContextUsageMessage[] = [];
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as { type?: unknown; message?: unknown };
		if (record.type === "message" && isMessageLike(record.message)) {
			messages.push(record.message);
		} else if (isMessageLike(entry)) {
			messages.push(entry);
		}
	}
	return messages;
}

function formatNumber(value: number): string {
	return Math.round(value)
		.toString()
		.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function createContextAccountingExtension(options: ContextAccountingOptions = {}): ExtensionFactory {
	const softThreshold = options.softThreshold ?? SOFT_THRESHOLD_PERCENT;

	const computeFromBranch = (ctx: ExtensionContext, contextWindow: number) => {
		let branch: unknown = [];
		try {
			branch = ctx.sessionManager?.getBranch();
		} catch {
			branch = [];
		}
		return summarizeContextUsage(extractBranchMessages(branch), contextWindow);
	};

	return (pi) => {
		pi.registerFlag("context-accounting", {
			description: "Append a context usage advisory to the system prompt when context usage is high",
			type: "boolean",
		});

		pi.registerCommand("context", {
			description: "Show estimated context window usage for the current branch",
			handler: async (_args, ctx) => {
				const contextWindow = ctx.model?.contextWindow || options.contextWindow || DEFAULT_CONTEXT_WINDOW;
				const summary = computeFromBranch(ctx, contextWindow);
				const message = [
					`Context usage (estimated): ${formatNumber(summary.estimatedTokens)} / ${formatNumber(contextWindow)} tokens (${summary.percentUsed.toFixed(1)}%, ${formatNumber(summary.remainingTokens)} remaining)`,
					`By role: user ${formatNumber(summary.byRole.user)}, assistant ${formatNumber(summary.byRole.assistant)}, toolResult ${formatNumber(summary.byRole.toolResult)}, other ${formatNumber(summary.byRole.other)}`,
				].join("\n");
				ctx.ui.notify(message, summary.aboveHardThreshold ? "warning" : "info");
			},
		});

		pi.on("before_agent_start", (event, ctx) => {
			if (pi.getFlag("context-accounting") !== true) return undefined;
			const contextWindow = options.contextWindow ?? ctx.model?.contextWindow;
			if (!contextWindow || contextWindow <= 0) return undefined;
			const summary = computeFromBranch(ctx, contextWindow);
			if (summary.percentUsed < softThreshold) return undefined;
			const advisory = `[context-accounting] ~${Math.round(summary.percentUsed)}% of context window estimated used (${formatNumber(summary.estimatedTokens)} / ${formatNumber(contextWindow)} tokens). Prefer targeted reads and concise outputs.`;
			return { systemPrompt: `${event.systemPrompt}\n\n${advisory}` };
		});
	};
}

export default createContextAccountingExtension();
