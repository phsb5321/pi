// Retry-After and x-ratelimit-reset-* header parsing for rate-limit aware backoff.

export type RetryDecisionCategory =
	| "rate-limit"
	| "overload"
	| "server-error"
	| "timeout"
	| "network"
	| "quota-exhausted"
	| "auth"
	| "invalid-request"
	| "context-overflow"
	| "aborted";

export interface RetryDecision {
	retryable: boolean;
	category: RetryDecisionCategory;
	retryAfterMs?: number;
	reason: string;
}

type HeadersInput = Headers | Record<string, string | string[] | undefined>;

function getHeader(headers: HeadersInput, name: string): string | undefined {
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	const lower = name.toLowerCase();
	for (const [key, val] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) {
			if (Array.isArray(val)) return val[0];
			return val;
		}
	}
	return undefined;
}

/** Parse duration strings like "6m0s", "1m30s", "500ms", "20s", "2h", "1.5s". */
function parseDurationMs(s: string): number | undefined {
	if (s === "") return undefined;
	const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
	const trimmed = s.trim();
	let total = 0;
	let lastIndex = 0;
	for (;;) {
		const match = re.exec(trimmed);
		if (match === null) break;
		if (match.index !== lastIndex) return undefined;
		const val = Number(match[1]);
		if (!Number.isFinite(val) || val < 0) return undefined;
		const unit = match[2];
		if (unit === "ms") total += val;
		else if (unit === "s") total += val * 1_000;
		else if (unit === "m") total += val * 60_000;
		else total += val * 3_600_000; // h
		lastIndex = match.index + match[0].length;
	}
	if (lastIndex !== trimmed.length || lastIndex === 0) return undefined;
	return total;
}

/** Estimate digit count of positive integer part to distinguish epoch-seconds from epoch-ms. */
function intDigits(n: number): number {
	return n <= 0 ? 1 : Math.floor(Math.log10(n)) + 1;
}

/**
 * Parse an x-ratelimit-reset-* value into milliseconds from nowMs.
 * Handles epoch-seconds (10 digits), epoch-ms (13 digits), and duration strings.
 */
function parseRatelimitResetMs(value: string, nowMs: number): number | undefined {
	const trimmed = value.trim();
	if (trimmed === "") return undefined;
	const num = Number(trimmed);
	if (Number.isFinite(num) && num >= 0) {
		const digits = intDigits(num);
		if (digits >= 13) return Math.max(0, num - nowMs); // epoch ms
		if (digits >= 10) return Math.max(0, num * 1_000 - nowMs); // epoch seconds
		// small number: treat as seconds duration (< 1 billion)
		return num * 1_000;
	}
	return parseDurationMs(trimmed);
}

/**
 * Parse retry-after-ms (or x-retry-after-ms) header value into ms.
 * Returns undefined for NaN, negative, Infinity, or empty.
 */
function parseRetryAfterMsHeader(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const val = Number(trimmed);
	if (!Number.isFinite(val) || val < 0) return undefined;
	return val;
}

/**
 * Parse a Retry-After header value (seconds float or HTTP-date) into ms from nowMs.
 * Returns undefined if the value is unparseable.
 */
function parseRetryAfterHeader(raw: string, nowMs: number): number | undefined {
	const trimmed = raw.trim();
	if (trimmed === "") return undefined;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds)) {
		if (seconds < 0) return undefined;
		return seconds * 1_000;
	}
	// Try as HTTP-date
	const parsed = Date.parse(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	return Math.max(0, parsed - nowMs);
}

/**
 * Parse retry/rate-limit headers into a wait duration in milliseconds.
 *
 * Priority order (HTTP semantics + provider extensions):
 *  1. retry-after-ms / x-retry-after-ms  (OpenAI/Azure ms convention)
 *  2. Retry-After as seconds or HTTP-date
 *  3. x-ratelimit-reset-tokens / x-ratelimit-reset-requests / x-ratelimit-reset (max of present)
 *
 * Returns undefined when no applicable header is present or all are unparseable.
 * Clamps to maxDelayMs (default 60 000 ms); pass Infinity for unclamped.
 */
export function parseRetryAfterMs(
	headers: HeadersInput,
	nowMs: number,
	options?: { maxDelayMs?: number },
): number | undefined {
	const maxDelayMs = options?.maxDelayMs ?? 60_000;

	const msHeader = getHeader(headers, "retry-after-ms") ?? getHeader(headers, "x-retry-after-ms");
	if (msHeader !== undefined) {
		const val = parseRetryAfterMsHeader(msHeader);
		if (val !== undefined) return Math.min(val, maxDelayMs);
		return undefined;
	}

	const retryAfter = getHeader(headers, "retry-after") ?? getHeader(headers, "Retry-After");
	if (retryAfter !== undefined) {
		const val = parseRetryAfterHeader(retryAfter, nowMs);
		if (val !== undefined) return Math.min(val, maxDelayMs);
		return undefined;
	}

	// x-ratelimit-reset-* headers — take the maximum (most restrictive window governs)
	const names = ["x-ratelimit-reset-tokens", "x-ratelimit-reset-requests", "x-ratelimit-reset"];
	let max: number | undefined;
	for (const name of names) {
		const raw = getHeader(headers, name);
		if (raw === undefined) continue;
		const val = parseRatelimitResetMs(raw, nowMs);
		if (val !== undefined) max = max === undefined ? val : Math.max(max, val);
	}
	if (max !== undefined) return Math.min(max, maxDelayMs);
	return undefined;
}

const CONTEXT_OVERFLOW_PATTERN =
	/context_length_exceeded|prompt\s+is\s+too\s+long|context\s+window\s+(?:is\s+)?(?:too\s+large|exceeded)/i;

const QUOTA_EXHAUSTED_BODY_PATTERN =
	/insufficient_quota|insufficient_balance|Insufficient\s+Balance|credit\s+balance\s+is\s+too\s+low|billing_hard_limit|You\s+have\s+hit\s+your\s+ChatGPT\s+usage\s+limit|ChatGPT\s+usage\s+limit|usage_limit_reached|usage\s+limit\s+reached|subscription_sharing_usage_limit_exceeded|GoUsageLimitError|FreeUsageLimitError|Monthly\s+usage\s+limit\s+reached|quota\s+exceeded|out\s+of\s+budget|available\s+balance/i;

/**
 * Returns true when the HTTP status (optionally with body text) indicates a transient
 * provider failure worth retrying, false for permanent errors.
 */
export function isRetryableProviderStatus(status: number, errorBodyText?: string): boolean {
	if (status === 401 || status === 403 || status === 404 || status === 402 || status === 422) return false;
	if (status === 400) return false;
	if (status === 429) {
		if (errorBodyText && QUOTA_EXHAUSTED_BODY_PATTERN.test(errorBodyText)) return false;
		return true;
	}
	if (status === 408 || status === 409) return true;
	if (status === 529) return true;
	if (status >= 500 && status <= 599) return true;
	return false;
}

/**
 * Full classification of a provider HTTP response into a retry decision with category,
 * retryability, server-hinted delay, and human-readable reason.
 */
export function classifyRetryDecision(
	status: number,
	headers: HeadersInput,
	bodyText: string | undefined,
	nowMs: number,
): RetryDecision {
	const retryAfterMs = parseRetryAfterMs(headers, nowMs);

	const shouldRetry = getHeader(headers, "x-should-retry");
	if (shouldRetry === "false") {
		return { retryable: false, category: "invalid-request", retryAfterMs, reason: "x-should-retry: false" };
	}

	if (status === 401) return { retryable: false, category: "auth", retryAfterMs, reason: "Unauthorized" };
	if (status === 403) return { retryable: false, category: "auth", retryAfterMs, reason: "Forbidden" };
	if (status === 402)
		return { retryable: false, category: "quota-exhausted", retryAfterMs, reason: "Payment Required" };

	if (status === 400) {
		if (bodyText && CONTEXT_OVERFLOW_PATTERN.test(bodyText)) {
			return { retryable: false, category: "context-overflow", retryAfterMs, reason: "Context length exceeded" };
		}
		return { retryable: false, category: "invalid-request", retryAfterMs, reason: "Bad Request" };
	}

	if (status === 404 || status === 422) {
		return { retryable: false, category: "invalid-request", retryAfterMs, reason: `HTTP ${status}` };
	}

	if (status === 429) {
		if (bodyText && QUOTA_EXHAUSTED_BODY_PATTERN.test(bodyText)) {
			return { retryable: false, category: "quota-exhausted", retryAfterMs, reason: "Quota exhausted" };
		}
		return { retryable: true, category: "rate-limit", retryAfterMs, reason: "Rate limited" };
	}

	if (status === 408) return { retryable: true, category: "timeout", retryAfterMs, reason: "Request Timeout" };
	if (status === 409) return { retryable: true, category: "server-error", retryAfterMs, reason: "Conflict" };
	if (status === 529) return { retryable: true, category: "overload", retryAfterMs, reason: "Overloaded" };

	if (status >= 500 && status <= 599) {
		return { retryable: true, category: "server-error", retryAfterMs, reason: `HTTP ${status}` };
	}

	return { retryable: false, category: "invalid-request", reason: `HTTP ${status}` };
}
