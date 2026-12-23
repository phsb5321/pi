import { describe, expect, it } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { streamSimple as streamAzureOpenAIResponses } from "../src/api/azure-openai-responses.ts";
import { streamSimple as streamGoogleInteractions } from "../src/api/google-interactions.ts";
import { streamSimple as streamMistral } from "../src/api/mistral-conversations.ts";
import { streamSimple as streamOpenAICodexResponses } from "../src/api/openai-codex-responses.ts";
import { streamSimple as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { streamSimple as streamPiMessages } from "../src/api/pi-messages.ts";
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "../src/types.ts";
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
