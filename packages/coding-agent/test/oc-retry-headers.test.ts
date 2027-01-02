// Tests for retry-policy extension: header parsing, classification, backoff, and stream stall.

import { describe, expect, it } from "vitest";
import {
	classifyRetryDecision,
	computeBackoffDelayMs,
	isRetryableProviderStatus,
	parseRetryAfterMs,
	StreamStallError,
	shouldRetryNow,
	wrapStreamWithStallTimeout,
} from "../src/extensions/retry-policy/index.ts";

// ---------------------------------------------------------------------------
// parseRetryAfterMs — retry-after-ms header
// ---------------------------------------------------------------------------

describe("parseRetryAfterMs: retry-after-ms", () => {
	it("parses retry-after-ms integer", () => {
		expect(parseRetryAfterMs({ "retry-after-ms": "5000" }, 0)).toBe(5000);
	});

	it("parses x-retry-after-ms float", () => {
		expect(parseRetryAfterMs({ "x-retry-after-ms": "2500.5" }, 0)).toBe(2500.5);
	});

	it("returns undefined for garbage retry-after-ms", () => {
		expect(parseRetryAfterMs({ "retry-after-ms": "NaN" }, 0)).toBeUndefined();
		expect(parseRetryAfterMs({ "retry-after-ms": "-1" }, 0)).toBeUndefined();
		expect(parseRetryAfterMs({ "retry-after-ms": "Infinity" }, 0)).toBeUndefined();
		expect(parseRetryAfterMs({ "retry-after-ms": "" }, 0)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs — Retry-After numeric / float / HTTP-date
// ---------------------------------------------------------------------------

describe("parseRetryAfterMs: Retry-After header", () => {
	it("parses integer seconds", () => {
		expect(parseRetryAfterMs({ "Retry-After": "30" }, 0)).toBe(30_000);
	});

	it("parses float seconds", () => {
		expect(parseRetryAfterMs({ "retry-after": "2.5" }, 0)).toBe(2_500);
	});

	it("parses HTTP-date (future)", () => {
		const dateStr = "Wed, 01 Jan 2027 22:00:00 GMT";
		const nowMs = 0;
		const expected = Math.min(Date.parse(dateStr), 60_000);
		expect(parseRetryAfterMs({ "Retry-After": dateStr }, nowMs)).toBe(expected);
	});

	it("returns 0 for past HTTP-date", () => {
		const pastDate = "Wed, 01 Jan 2020 00:00:00 GMT";
		expect(parseRetryAfterMs({ "Retry-After": pastDate }, Date.now())).toBe(0);
	});

	it("returns undefined for negative seconds", () => {
		expect(parseRetryAfterMs({ "retry-after": "-5" }, 0)).toBeUndefined();
	});

	it("returns undefined for invalid value", () => {
		expect(parseRetryAfterMs({ "retry-after": "not-a-date-or-number" }, 0)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs — x-ratelimit-reset-* headers
// ---------------------------------------------------------------------------

describe("parseRetryAfterMs: x-ratelimit-reset-* headers", () => {
	const nowMs = 1_798_850_000_000; // ~2027-01-01

	it("parses epoch seconds (10 digits)", () => {
		const epochSec = 1_798_850_060; // nowMs/1000 + 60
		const result = parseRetryAfterMs({ "x-ratelimit-reset-tokens": String(epochSec) }, nowMs, {
			maxDelayMs: Infinity,
		});
		expect(result).toBeCloseTo(60_000, -1);
	});

	it("parses fractional epoch seconds", () => {
		const epochSec = 1_798_850_060.5;
		const result = parseRetryAfterMs({ "x-ratelimit-reset-tokens": String(epochSec) }, nowMs, {
			maxDelayMs: Infinity,
		});
		expect(result).toBeCloseTo(60_500, -1);
	});

	it("parses epoch milliseconds (13 digits)", () => {
		const epochMs = nowMs + 90_000;
		const result = parseRetryAfterMs({ "x-ratelimit-reset-tokens": String(epochMs) }, nowMs, {
			maxDelayMs: Infinity,
		});
		expect(result).toBeCloseTo(90_000, -1);
	});

	it("parses duration 6m0s = 360000ms", () => {
		expect(parseRetryAfterMs({ "x-ratelimit-reset-tokens": "6m0s" }, nowMs, { maxDelayMs: Infinity })).toBe(360_000);
	});

	it("parses duration 1m30s = 90000ms", () => {
		expect(parseRetryAfterMs({ "x-ratelimit-reset-requests": "1m30s" }, nowMs, { maxDelayMs: Infinity })).toBe(
			90_000,
		);
	});

	it("parses duration 500ms", () => {
		expect(parseRetryAfterMs({ "x-ratelimit-reset-tokens": "500ms" }, nowMs, { maxDelayMs: Infinity })).toBe(500);
	});

	it("parses duration 20s", () => {
		expect(parseRetryAfterMs({ "x-ratelimit-reset-tokens": "20s" }, nowMs, { maxDelayMs: Infinity })).toBe(20_000);
	});

	it("chooses max when multiple ratelimit headers present", () => {
		const headers = {
			"x-ratelimit-reset-tokens": "6m0s",
			"x-ratelimit-reset-requests": "1m30s",
		};
		expect(parseRetryAfterMs(headers, nowMs, { maxDelayMs: Infinity })).toBe(360_000);
	});

	it("returns undefined for garbage ratelimit header", () => {
		expect(parseRetryAfterMs({ "x-ratelimit-reset-tokens": "NaN" }, nowMs)).toBeUndefined();
	});

	it("returns undefined when no headers present", () => {
		expect(parseRetryAfterMs({}, nowMs)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs — garbage / negative / Infinity inputs
// ---------------------------------------------------------------------------

describe("parseRetryAfterMs: garbage inputs", () => {
	it("returns undefined for Infinity string", () => {
		expect(parseRetryAfterMs({ "retry-after-ms": "Infinity" }, 0)).toBeUndefined();
	});

	it("returns undefined for negative retry-after-ms", () => {
		expect(parseRetryAfterMs({ "retry-after-ms": "-100" }, 0)).toBeUndefined();
	});

	it("returns undefined for empty header value", () => {
		expect(parseRetryAfterMs({ "retry-after-ms": "" }, 0)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// parseRetryAfterMs — case-insensitive header lookup
// ---------------------------------------------------------------------------

describe("parseRetryAfterMs: case-insensitive lookup", () => {
	it("accepts Headers instance with mixed-case key", () => {
		const h = new Headers({ "Retry-After": "5" });
		expect(parseRetryAfterMs(h, 0)).toBe(5_000);
	});

	it("accepts plain object with title-case key", () => {
		expect(parseRetryAfterMs({ "Retry-After": "5" }, 0)).toBe(5_000);
	});

	it("accepts plain object with lowercase key", () => {
		expect(parseRetryAfterMs({ "retry-after": "5" }, 0)).toBe(5_000);
	});

	it("accepts Headers instance with x-ratelimit-reset-tokens", () => {
		const h = new Headers({ "X-RateLimit-Reset-Tokens": "30s" });
		expect(parseRetryAfterMs(h, 0, { maxDelayMs: Infinity })).toBe(30_000);
	});
});

// ---------------------------------------------------------------------------
// classifyRetryDecision
// ---------------------------------------------------------------------------

describe("classifyRetryDecision", () => {
	const nowMs = 1_798_850_000_000;

	it("429 with Retry-After → rate-limit retryable + retryAfterMs", () => {
		const result = classifyRetryDecision(429, { "retry-after": "10" }, undefined, nowMs);
		expect(result.retryable).toBe(true);
		expect(result.category).toBe("rate-limit");
		expect(result.retryAfterMs).toBe(10_000);
	});

	it("529 → overload retryable", () => {
		const result = classifyRetryDecision(529, {}, undefined, nowMs);
		expect(result.retryable).toBe(true);
		expect(result.category).toBe("overload");
	});

	it("500 → server-error retryable", () => {
		const result = classifyRetryDecision(500, {}, undefined, nowMs);
		expect(result.retryable).toBe(true);
		expect(result.category).toBe("server-error");
	});

	it("503 → server-error retryable", () => {
		const result = classifyRetryDecision(503, {}, undefined, nowMs);
		expect(result.retryable).toBe(true);
		expect(result.category).toBe("server-error");
	});

	it("401 → auth non-retryable", () => {
		const result = classifyRetryDecision(401, {}, undefined, nowMs);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("auth");
	});

	it("403 → auth non-retryable", () => {
		const result = classifyRetryDecision(403, {}, undefined, nowMs);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("auth");
	});

	it("400 + context_length_exceeded → context-overflow non-retryable", () => {
		const result = classifyRetryDecision(400, {}, '{"error": "context_length_exceeded"}', nowMs);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("context-overflow");
	});

	it("400 + prompt too long message → context-overflow non-retryable", () => {
		const result = classifyRetryDecision(400, {}, "prompt is too long: 250000 tokens > 200000 maximum", nowMs);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("context-overflow");
	});

	it("402 + Insufficient Balance body → quota-exhausted non-retryable", () => {
		const result = classifyRetryDecision(402, {}, "Insufficient Balance", nowMs);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("quota-exhausted");
	});

	it("429 + ChatGPT usage limit text → quota-exhausted non-retryable", () => {
		const result = classifyRetryDecision(
			429,
			{},
			"You have hit your ChatGPT usage limit. Please try again later.",
			nowMs,
		);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("quota-exhausted");
	});

	it("429 + insufficient_quota in JSON body → quota-exhausted non-retryable", () => {
		const body = JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your quota." } });
		const result = classifyRetryDecision(429, {}, body, nowMs);
		expect(result.retryable).toBe(false);
		expect(result.category).toBe("quota-exhausted");
	});

	it("408 → timeout retryable", () => {
		const result = classifyRetryDecision(408, {}, undefined, nowMs);
		expect(result.retryable).toBe(true);
		expect(result.category).toBe("timeout");
	});
});

// ---------------------------------------------------------------------------
// isRetryableProviderStatus
// ---------------------------------------------------------------------------

describe("isRetryableProviderStatus", () => {
	it("429 without body → retryable", () => {
		expect(isRetryableProviderStatus(429)).toBe(true);
	});

	it("500 → retryable", () => {
		expect(isRetryableProviderStatus(500)).toBe(true);
	});

	it("529 → retryable", () => {
		expect(isRetryableProviderStatus(529)).toBe(true);
	});

	it("401 → not retryable", () => {
		expect(isRetryableProviderStatus(401)).toBe(false);
	});

	it("400 → not retryable", () => {
		expect(isRetryableProviderStatus(400)).toBe(false);
	});

	it("429 + quota body → not retryable", () => {
		expect(isRetryableProviderStatus(429, "insufficient_quota")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// computeBackoffDelayMs / shouldRetryNow
// ---------------------------------------------------------------------------

describe("computeBackoffDelayMs", () => {
	const opts = { random: () => 0.5 };

	it("attempt=1 with r=0.5 → baseMs*0.5", () => {
		const result = computeBackoffDelayMs(1, {}, opts);
		expect(result).toBeCloseTo(500, 1);
	});

	it("attempt=2 is larger than attempt=1 (monotonic with r=0.5)", () => {
		const a1 = computeBackoffDelayMs(1, {}, opts);
		const a2 = computeBackoffDelayMs(2, {}, opts);
		expect(a2).toBeGreaterThan(a1);
	});

	it("attempt=5 hits cap at maxMs*r", () => {
		const maxMs = 8_000;
		const result = computeBackoffDelayMs(5, {}, { ...opts, baseMs: 1_000, maxMs });
		expect(result).toBeCloseTo(maxMs * 0.5, 1);
	});

	it("retryAfterMs floor wins over zero jitter (r=0)", () => {
		const result = computeBackoffDelayMs(1, { retryAfterMs: 5_000 }, { random: () => 0 });
		expect(result).toBeGreaterThanOrEqual(5_000);
	});
});

describe("shouldRetryNow", () => {
	it("returns shouldRetry=true when under budget", () => {
		const result = shouldRetryNow(1, {}, { hardMaxMs: 60_000 });
		expect(result.shouldRetry).toBe(true);
	});

	it("returns shouldRetry=false when retryAfterMs exceeds hardMaxMs", () => {
		const result = shouldRetryNow(1, { retryAfterMs: 90_000 }, { hardMaxMs: 60_000, random: () => 0 });
		expect(result.shouldRetry).toBe(false);
		expect(result.reason).toBe("retry-after exceeds budget");
	});
});

// ---------------------------------------------------------------------------
// wrapStreamWithStallTimeout
// ---------------------------------------------------------------------------

async function collectWithTimeout<T>(gen: AsyncGenerator<T>, limitMs = 5_000): Promise<T[]> {
	const items: T[] = [];
	const deadline = Date.now() + limitMs;
	for await (const item of gen) {
		items.push(item);
		if (Date.now() > deadline) throw new Error("collectWithTimeout: exceeded limit");
	}
	return items;
}

describe("wrapStreamWithStallTimeout", () => {
	it("yields chunks that arrive faster than stallMs", async () => {
		const chunks = ["a", "b", "c"];
		const stream = new ReadableStream<string>({
			start(controller) {
				for (const c of chunks) controller.enqueue(c);
				controller.close();
			},
		});
		const gen = wrapStreamWithStallTimeout(stream, 200);
		const result = await collectWithTimeout(gen);
		expect(result).toEqual(chunks);
	});

	it("rejects with StreamStallError when stream hangs", async () => {
		let cancelCalled = false;
		const stream = new ReadableStream<string>({
			start(controller) {
				controller.enqueue("chunk1");
				setTimeout(() => controller.enqueue("chunk2"), 30);
				// deliberate hang after chunk2
			},
			cancel() {
				cancelCalled = true;
			},
		});
		const gen = wrapStreamWithStallTimeout(stream, 80);
		const c1 = await gen.next();
		expect(c1.value).toBe("chunk1");
		const c2 = await gen.next();
		expect(c2.value).toBe("chunk2");
		await expect(gen.next()).rejects.toBeInstanceOf(StreamStallError);
		expect(cancelCalled).toBe(true);
	});

	it("StreamStallError message includes stallMs", async () => {
		const stream = new ReadableStream<string>({ start() {} });
		const gen = wrapStreamWithStallTimeout(stream, 50);
		let err: unknown;
		try {
			await gen.next();
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(StreamStallError);
		expect((err as StreamStallError).message).toContain("50");
	});

	it("continuous chunks faster than stallMs never false-stall", async () => {
		const chunkCount = 10;
		const intervalMs = 20;
		const stallMs = 100; // much larger than interval

		const stream = new ReadableStream<number>({
			start(controller) {
				let i = 0;
				const id = setInterval(() => {
					controller.enqueue(i++);
					if (i >= chunkCount) {
						clearInterval(id);
						controller.close();
					}
				}, intervalMs);
			},
		});

		const gen = wrapStreamWithStallTimeout(stream, stallMs);
		const items = await collectWithTimeout(gen);
		expect(items.length).toBe(chunkCount);
	});
});
