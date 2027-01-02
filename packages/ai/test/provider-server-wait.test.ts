import { describe, expect, it, vi } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamAzureOpenAIResponses } from "../src/api/azure-openai-responses.ts";
import { streamSimple as streamGoogleInteractions } from "../src/api/google-interactions.ts";
import { streamSimple as streamMistral } from "../src/api/mistral-conversations.ts";
import { streamSimple as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { streamSimple as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { streamSimple as streamPiMessages } from "../src/api/pi-messages.ts";
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "../src/types.ts";
import { classifyAssistantError, isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });

function createModel<TApi extends Api>(api: TApi): Model<TApi> {
	return {
		id: "test-model",
		name: "Test Model",
		api,
		provider: "test-provider",
		baseUrl: "https://upstream.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10_000,
		maxTokens: 1_000,
	};
}

/** Options for one request that the server rejects with these headers. The real SDKs build the error. */
function rejectedWith(headers: Record<string, string>): SimpleStreamOptions {
	return {
		apiKey: "test-key",
		maxRetries: 0,
		fetch: async () =>
			new Response(JSON.stringify({ error: { message: "rate limited" } }), {
				status: 429,
				headers: { "content-type": "application/json", ...headers },
			}),
	};
}

const codexKey = `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } }))}.signature`;

const clients: Record<string, (options: SimpleStreamOptions) => Promise<AssistantMessage>> = {
	"anthropic-messages": (options) => streamAnthropic(createModel("anthropic-messages"), context, options).result(),
	"azure-openai-responses": (options) =>
		streamAzureOpenAIResponses(createModel("azure-openai-responses"), context, options).result(),
	"google-interactions": (options) =>
		streamGoogleInteractions(createModel("google-interactions"), context, {
			...options,
			headers: { authorization: "Bearer test-key" },
		}).result(),
	"mistral-conversations": (options) => streamMistral(createModel("mistral-conversations"), context, options).result(),
	"openai-codex-responses": (options) =>
		streamOpenAICodexResponses(createModel("openai-codex-responses"), context, {
			...options,
			apiKey: codexKey,
			transport: "sse",
		}).result(),
	"openai-completions": (options) =>
		streamOpenAICompletions(createModel("openai-completions"), context, options).result(),
	"openai-responses": (options) => streamOpenAIResponses(createModel("openai-responses"), context, options).result(),
	"pi-messages": (options) => streamPiMessages(createModel("pi-messages"), context, options).result(),
};

describe("terminal SDK dispositions", () => {
	it.each(["openai-completions", "openai-responses", "azure-openai-responses", "anthropic-messages"])(
		"%s: rejects a quota code hidden behind a throttle message at both retry layers",
		async (api) => {
			const fetch = vi.fn(
				async () =>
					new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "Rate limit exceeded" } }), {
						status: 429,
						headers: { "content-type": "application/json", "x-should-retry": "true", "retry-after-ms": "0" },
					}),
			);
			const result = await retryAssistantCall(
				() => clients[api]!({ ...rejectedWith({}), maxRetries: 1, fetch }),
				{ enabled: true, maxRetries: 1, baseDelayMs: 1 },
				undefined,
			);
			expect(result.stopReason).toBe("error");
			expect(isRetryableAssistantError(result)).toBe(false);
			expect(fetch).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		["minimax", 2056, 1],
		["minimax-cn", 2067, 1],
		["test-provider", 2056, 2],
		["minimax", 1039, 2],
	] as const)("%s: applies the provider-specific limit %i before SDK retry", async (provider, code, calls) => {
		const fetch = vi.fn(
			async () =>
				new Response(JSON.stringify({ error: { code, message: "Rate limit exceeded" } }), {
					status: 429,
					headers: { "content-type": "application/json", "retry-after-ms": "0" },
				}),
		);
		const message = await streamAnthropic({ ...createModel("anthropic-messages"), provider }, context, {
			...rejectedWith({}),
			maxRetries: 1,
			fetch,
		}).result();
		expect(message.stopReason).toBe("error");
		expect(isRetryableAssistantError(message)).toBe(calls === 2);
		expect(fetch).toHaveBeenCalledTimes(calls);
	});

	it.each(["openai-completions", "openai-responses", "azure-openai-responses"])(
		"%s: keeps a terminal type beyond the diagnostic truncation boundary",
		async (api) => {
			const error = { message: `Rate limit ${"x".repeat(4100)}`, type: "insufficient_quota" };
			const fetch = vi.fn(
				async () =>
					new Response(JSON.stringify({ error }), {
						status: 429,
						headers: {
							"content-type": "application/json",
							"retry-after-ms": "0",
							"x-anthropic-throttle-queue-timeout": "1",
						},
					}),
			);
			const result = await clients[api]!({ ...rejectedWith({}), maxRetries: 1, fetch });
			expect(result.errorMessage).toContain("truncated");
			expect(result.gatewayQueued).toBe(true);
			expect(classifyAssistantError(result)).toEqual({ kind: "terminal", reason: "insufficient_quota" });
			expect(fetch).toHaveBeenCalledTimes(1);
		},
	);

	it("does not read a terminal disposition out of gateway HTML at the SDK layer", async () => {
		const fetch = vi.fn(
			async () =>
				new Response("<html>billing 403</html>", {
					status: 520,
					headers: { "content-type": "text/html", "retry-after-ms": "0" },
				}),
		);
		const message = await clients["openai-responses"]!({ ...rejectedWith({}), maxRetries: 1, fetch });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(isRetryableAssistantError(message)).toBe(true);
	});
});

describe("gateway errors", () => {
	it.each(Object.keys(clients))("%s: keep the status and delay, not the HTML page", async (api) => {
		const message = await clients[api]!({
			apiKey: "test-key",
			maxRetries: 0,
			fetch: async () =>
				new Response("<html>\n<head></head><body>private-marker: billing 403</body></html>", {
					status: 520,
					headers: { "content-type": "text/html", "retry-after": "3" },
				}),
		});

		expect(message.errorMessage).toContain("520");
		expect(JSON.stringify(message)).not.toMatch(/<html|private-marker/);
		expect(message.retryAfterMs).toBe(3000);
		expect(isRetryableAssistantError(message)).toBe(true);
	});
});

describe("Codex HTTP failures", () => {
	const codex = clients["openai-codex-responses"]!;

	it.each([
		[429, { type: "usage_not_included" }, "terminal"],
		[429, { type: "usage_limit_reached", code: "insufficient_quota" }, "terminal"],
		[401, { type: "usage_limit_reached" }, "terminal"],
		[403, { code: "usage_limit_reached" }, "terminal"],
		[429, { code: "usage_limit_reached" }, "pool-limit"],
	] as const)("preserves the meaning of a Codex reset: %i %j", async (status, fields, kind) => {
		const error = { ...fields, resets_at: Date.now() / 1000 + 120 };
		const fetch = vi.fn(
			async () => new Response(JSON.stringify({ error }), { status, headers: { "retry-after": "0" } }),
		);
		const result = await codex({ maxRetries: 1, fetch });
		expect(result.stopReason).toBe("error");
		expect(classifyAssistantError(result).kind).toBe(kind);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("recovers from a gateway error and then a short throttle on the same model", async () => {
		vi.useFakeTimers();
		try {
			const responses = [
				new Response("<html>private-marker</html>", { status: 520 }),
				new Response('{"error":{"code":"rate_limit_exceeded","message":"Busy"}}', {
					status: 429,
					headers: { "retry-after": "3" },
				}),
				new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
			];
			const waits: number[] = [];
			const fetch = vi.fn(async () => responses.shift()!);
			const result = retryAssistantCall(
				() => codex({ fetch }),
				{ enabled: true, maxRetries: 2, baseDelayMs: 100 },
				undefined,
				{
					onRetryScheduled: (_attempt, _max, delay) => {
						waits.push(delay);
					},
				},
			);
			await vi.advanceTimersByTimeAsync(3099);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(await result).toMatchObject({ stopReason: "stop", model: "test-model", provider: "test-provider" });
			expect(waits).toEqual([100, 3000]);
			expect(fetch).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ type: "rate_limit_error", code: "rate_limit_exceeded", message: "Slow down" },
		{ message: "Busy" },
		{ type: "temporarily_unavailable", code: 429 },
	])("does not invent a ChatGPT quota for a throttle: %j", async (error) => {
		const result = await codex({
			fetch: async () => new Response(JSON.stringify({ error }), { status: 429, headers: { "retry-after": "3" } }),
		});
		expect(result.errorMessage).toContain("429");
		expect(result.errorMessage).not.toContain("usage limit");
		expect(result.retryAfterMs).toBe(3000);
		expect(isRetryableAssistantError(result)).toBe(true);
	});

	it.each([
		{ type: "usage_limit_reached", plan_type: "pro", resets_at: 2_000_000_000 },
		{ type: "usage_not_included" },
		{ code: "subscription_sharing_usage_limit_exceeded" },
		{ type: "rate_limit_error", code: "insufficient_quota" },
	])("stops at the first explicit quota response even with a wait header: %j", async (error) => {
		let requests = 0;
		const result = await codex({
			maxRetries: 2,
			fetch: async () => {
				requests++;
				return new Response(JSON.stringify({ error }), { status: 429, headers: { "retry-after": "0" } });
			},
		});
		expect(requests).toBe(1);
		expect(isRetryableAssistantError(result)).toBe(false);
		if (error.plan_type)
			expect(result.errorMessage).toMatch(/ChatGPT usage limit \(pro plan\)\. Try again in ~\d+ min/);
	});

	it("does not mistake a rejected request for a network failure or trust status codes in a page", async () => {
		let requests = 0;
		const result = await codex({
			maxRetries: 1,
			fetch: async () => {
				requests++;
				return new Response("  <!DOCTYPE HTML><html>private-marker 520 rate limit</html>", {
					status: 403,
					headers: { "retry-after": "0" },
				});
			},
		});
		expect(requests).toBe(1);
		expect(result.errorMessage).toContain("403");
		expect(result.errorMessage).not.toContain("private-marker");
		expect(isRetryableAssistantError(result)).toBe(false);
	});
});

describe("a wait that the server names reaches the message", () => {
	it.each(Object.keys(clients))("%s: Retry-After", async (api) => {
		const message = await clients[api]!(rejectedWith({ "retry-after": "37" }));

		expect(message.stopReason).toBe("error");
		expect(message.retryAfterMs).toBe(37_000);
		expect(message.gatewayQueued).toBeUndefined();
	});

	it.each(Object.keys(clients))("%s: gateway queue timeout", async (api) => {
		const message = await clients[api]!(
			rejectedWith({ "retry-after": "5", "x-anthropic-throttle-queue-timeout": "1" }),
		);

		expect(message.gatewayQueued).toBe(true);
		expect(message.retryAfterMs).toBe(5_000);
	});

	it.each(Object.keys(clients))("%s: no wait named", async (api) => {
		const message = await clients[api]!(rejectedWith({}));

		expect(message.stopReason).toBe("error");
		expect(message).not.toHaveProperty("retryAfterMs");
		expect(message).not.toHaveProperty("gatewayQueued");
	});
});
