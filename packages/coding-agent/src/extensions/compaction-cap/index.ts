// Capped replacement-style compaction summaries (TK1 pi-intelligence-lab port).
// Replaces Pi's default compaction summary with a bounded, replacement-style summary.
// Default behavior: opt-in via --flag compaction-cap or options.enabled = true.

import { randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai/compat";
import { serializeConversation } from "../../core/compaction/utils.ts";
import type {
	ExtensionContext,
	ExtensionFactory,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
} from "../../core/extensions/types.ts";
import { convertToLlm } from "../../core/messages.ts";
import { validateCappedSummary } from "./guard.ts";
import { buildCompactionSystemPrompt, buildCompactionUserPrompt } from "./prompt.ts";

export const SUMMARY_MAX_TOKENS = 4096;
export const SUMMARY_MAX_CHARS = 16_000;

export interface CompactionCapExtensionOptions {
	/** Force-enable without --flag (useful for tests and SDK). */
	enabled?: boolean;
	/** Max output tokens for the LLM call. Default: 4096. */
	maxTokens?: number;
	/** Hard character cap on returned summary. Default: 16000. */
	maxChars?: number;
	/** Timeout in ms for the LLM call. Default: 45000. */
	timeoutMs?: number;
	/**
	 * Injectable completion function for tests.
	 * When undefined, uses ctx.model + ctx.modelRegistry.complete().
	 */
	complete?: (args: {
		systemPrompt: string;
		userPrompt: string;
		maxTokens: number;
		signal: AbortSignal;
	}) => Promise<{ text: string; usage?: Usage }>;
}

interface Stats {
	summariesGenerated: number;
	fallbacks: number;
}

export function createCompactionCapExtension(options: CompactionCapExtensionOptions = {}): ExtensionFactory {
	const maxTokens = options.maxTokens ?? SUMMARY_MAX_TOKENS;
	const maxChars = options.maxChars ?? SUMMARY_MAX_CHARS;
	const timeoutMs = options.timeoutMs ?? 45_000;

	const stats: Stats = { summariesGenerated: 0, fallbacks: 0 };

	return (pi) => {
		pi.registerFlag("compaction-cap", {
			description: "Use capped replacement compaction summaries (TK1)",
			type: "boolean",
		});

		pi.on?.("session_before_unload", () => undefined);
		pi.registerCommand("compaction-cap-status", {
			description: "Show capped compaction extension status",
			handler: async (_args, ctx) => {
				const active = options.enabled === true || pi.getFlag("compaction-cap") === true;
				ctx.ui.notify(
					JSON.stringify({
						mode: active ? "capped" : "default",
						maxChars,
						maxTokens,
						summariesGenerated: stats.summariesGenerated,
						fallbacks: stats.fallbacks,
					}),
					"info",
				);
			},
		});

		pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
			// Only active when flag or options.enabled is set.
			if (options.enabled !== true && pi.getFlag("compaction-cap") !== true) {
				return undefined;
			}

			const { preparation, signal } = event;

			// Fail-open: abort already fired.
			if (signal.aborted) {
				stats.fallbacks++;
				return undefined;
			}

			// Fail-open: no model and no injected complete.
			if (!ctx.model && !options.complete) {
				stats.fallbacks++;
				return undefined;
			}

			// Fail-open: firstKeptEntryId missing.
			if (!preparation.firstKeptEntryId) {
				stats.fallbacks++;
				return undefined;
			}

			try {
				const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
				const conversationText = serializeConversation(convertToLlm(allMessages));

				const systemPrompt = buildCompactionSystemPrompt(maxChars);
				const userPrompt = buildCompactionUserPrompt({
					previousSummary: preparation.previousSummary,
					customInstructions: event.customInstructions,
					fileOps: preparation.fileOps,
					conversationText,
					maxChars,
				});

				// Compose inner abort: respect event.signal + timeout.
				const timeoutController = new AbortController();
				const timer = setTimeout(() => {
					timeoutController.abort();
				}, timeoutMs);

				// Clean up timer when event signal fires.
				const onEventAbort = (): void => {
					clearTimeout(timer);
					timeoutController.abort();
				};
				signal.addEventListener("abort", onEventAbort, { once: true });

				let innerSignal: AbortSignal;
				if (typeof AbortSignal.any === "function") {
					innerSignal = AbortSignal.any([signal, timeoutController.signal]);
				} else {
					// Fallback: manual composition.
					const composed = new AbortController();
					const abortComposed = (): void => composed.abort();
					signal.addEventListener("abort", abortComposed, { once: true });
					timeoutController.signal.addEventListener("abort", abortComposed, { once: true });
					innerSignal = composed.signal;
				}

				let raw: string;
				let usage: Usage | undefined;

				try {
					if (options.complete) {
						const result = await options.complete({
							systemPrompt,
							userPrompt,
							maxTokens,
							signal: innerSignal,
						});
						raw = result.text;
						usage = result.usage;
					} else {
						// Runtime path: use ctx.model + modelRegistry.complete().
						const model = ctx.model!;
						const response = await ctx.modelRegistry.complete(
							model,
							{
								systemPrompt,
								messages: [
									{
										role: "user",
										content: [{ type: "text", text: userPrompt }],
										timestamp: Date.now(),
									},
								],
							},
							{
								maxTokens,
								signal: innerSignal,
								cacheRetention: "none",
								sessionId: randomUUID(),
							},
						);
						raw = response.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map((c) => c.text)
							.join("\n");
						usage = response.usage;
					}
				} finally {
					clearTimeout(timer);
					signal.removeEventListener("abort", onEventAbort);
				}

				if (signal.aborted) {
					stats.fallbacks++;
					return undefined;
				}

				const validation = validateCappedSummary(raw, maxChars, preparation.previousSummary);
				if (!validation.ok) {
					stats.fallbacks++;
					return undefined;
				}

				stats.summariesGenerated++;
				const result: SessionBeforeCompactResult = {
					compaction: {
						summary: validation.summary,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						usage,
						details: { capped: true, maxChars },
					},
				};
				return result;
			} catch {
				stats.fallbacks++;
				return undefined;
			}
		});

		// Expose stats for tests (attached to factory return value via closure).
	};
}

/** Pure accessor for extension stats — inject via options.getStats in tests. */
export function createStatsAccessor(): { getStats: () => Stats; reset: () => void } {
	const s: Stats = { summariesGenerated: 0, fallbacks: 0 };
	return {
		getStats: () => ({ ...s }),
		reset: () => {
			s.summariesGenerated = 0;
			s.fallbacks = 0;
		},
	};
}

export default createCompactionCapExtension();
