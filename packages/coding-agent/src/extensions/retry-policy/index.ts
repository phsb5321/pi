/**
 * Retry-policy extension: observes rate-limit / overload headers from after_provider_response,
 * stores a session-scoped cooldown timestamp, and gates lane_status admission when active.
 * Enable with --flag retry-policy.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { classifyRetryDecision } from "./headers.ts";

export type { BackoffOptions, BackoffResult } from "./backoff.ts";
export { computeBackoffDelayMs, shouldRetryNow } from "./backoff.ts";
export type { RetryDecision, RetryDecisionCategory } from "./headers.ts";
export { classifyRetryDecision, isRetryableProviderStatus, parseRetryAfterMs } from "./headers.ts";
export { StreamStallError, wrapStreamWithStallTimeout } from "./stall.ts";

export interface RetryPolicyExtensionOptions {
	/** Hard cap on accepted server-hinted cooldowns in ms (default: unlimited). */
	maxCooldownMs?: number;
}

/** Pure helper: ms remaining until `retryAfterUntilMs`, floored to 0. */
export function getCooldownRemainingMs(retryAfterUntilMs: number, nowMs?: number): number {
	return Math.max(0, retryAfterUntilMs - (nowMs ?? Date.now()));
}

export function createRetryPolicyExtension(options: RetryPolicyExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("retry-policy", {
			description: "Enable retry-policy header observer (records Retry-After cooldowns and gates lane_status)",
			type: "boolean",
		});

		let retryAfterUntilMs = 0;

		pi.on("after_provider_response", (_event, _ctx) => {
			if (pi.getFlag("retry-policy") !== true) return;
			const event = _event;
			const decision = classifyRetryDecision(event.status, event.headers, undefined, Date.now());
			if (decision.retryAfterMs === undefined) return;
			const until = Date.now() + decision.retryAfterMs;
			if (options.maxCooldownMs !== undefined && decision.retryAfterMs > options.maxCooldownMs) return;
			retryAfterUntilMs = Math.max(retryAfterUntilMs, until);
		});

		pi.on("lane_status", (_event, _ctx) => {
			if (pi.getFlag("retry-policy") !== true) return undefined;
			const now = Date.now();
			if (retryAfterUntilMs <= now) return undefined;
			return { accepting: false, retryAt: retryAfterUntilMs, reason: "Rate-limit cooldown active" };
		});

		pi.on?.("session_before_unload", () => undefined);
		pi.registerCommand("retry-cooldown", {
			description: "Show the current rate-limit cooldown status observed by the retry-policy extension",
			handler: async (_args, ctx) => {
				const now = Date.now();
				const remaining = getCooldownRemainingMs(retryAfterUntilMs, now);
				if (remaining <= 0) {
					ctx.ui.notify("No active rate-limit cooldown.", "info");
				} else {
					const secs = Math.ceil(remaining / 1_000);
					const until = new Date(retryAfterUntilMs).toISOString();
					ctx.ui.notify(`Rate-limit cooldown: ${secs}s remaining (until ${until}).`, "info");
				}
			},
		});
	};
}

export default createRetryPolicyExtension();
