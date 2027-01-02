// Exponential backoff with full jitter and server-hint floor for retry policy.

export interface BackoffOptions {
	/** Base delay in ms (default 1000). */
	baseMs?: number;
	/** Soft cap for exponential growth (default 60 000). */
	maxMs?: number;
	/** Hard budget: if computed delay OR retryAfterMs exceeds this, shouldRetryNow returns false. */
	hardMaxMs?: number;
	/** nowMs unused here but kept for API symmetry with classifyRetryDecision callers. */
	nowMs?: number;
	/** Injected random source for deterministic tests. Defaults to Math.random. */
	random?: () => number;
}

export interface BackoffResult {
	delayMs: number;
	shouldRetry: boolean;
	reason?: string;
}

const DEFAULT_BASE_MS = 1_000;
const DEFAULT_MAX_MS = 60_000;

/**
 * Compute a backoff delay for a given attempt (1-indexed).
 * Formula: `random() * min(baseMs * 2^(attempt-1), maxMs)`, then floored to retryAfterMs.
 */
export function computeBackoffDelayMs(
	attempt: number,
	decision: { retryAfterMs?: number },
	options?: BackoffOptions,
): number {
	const baseMs = options?.baseMs ?? DEFAULT_BASE_MS;
	const maxMs = options?.maxMs ?? DEFAULT_MAX_MS;
	const random = options?.random ?? Math.random;

	const exponential = baseMs * 2 ** Math.max(0, attempt - 1);
	const cap = Math.min(exponential, maxMs);
	const jittered = random() * cap;

	const floor = decision.retryAfterMs ?? 0;
	return Math.max(jittered, floor);
}

/**
 * Decide whether to retry and how long to wait.
 * Returns `{ shouldRetry: false }` when the computed delay (or retryAfterMs itself) exceeds hardMaxMs.
 */
export function shouldRetryNow(
	attempt: number,
	decision: { retryAfterMs?: number },
	options?: BackoffOptions,
): BackoffResult {
	const hardMaxMs = options?.hardMaxMs;

	if (hardMaxMs !== undefined && decision.retryAfterMs !== undefined && decision.retryAfterMs > hardMaxMs) {
		return { delayMs: 0, shouldRetry: false, reason: "retry-after exceeds budget" };
	}

	const delayMs = computeBackoffDelayMs(attempt, decision, options);

	if (hardMaxMs !== undefined && delayMs > hardMaxMs) {
		return { delayMs: 0, shouldRetry: false, reason: "retry-after exceeds budget" };
	}

	return { delayMs, shouldRetry: true };
}
