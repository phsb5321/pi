import { createAssistantMessageEventStream, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime, type SharedProviderInvocation } from "../src/core/model-runtime.ts";

const model: Model<"openai-completions"> = {
	id: "owned",
	name: "Owned",
	provider: "fixture-fenced",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 64000,
	maxTokens: 1024,
};
const context = { messages: [] };

async function fixture() {
	const calls: string[] = [];
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	runtime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "local-fixture-only",
		models: [model, { ...model, id: "wrong" }],
		streamSimple(request) {
			calls.push(request.id);
			const stream = createAssistantMessageEventStream();
			stream.end({
				...fauxAssistantMessage("fixture"),
				provider: request.provider,
				model: request.id,
				api: request.api,
			});
			return stream;
		},
	});
	return { runtime, calls };
}

describe("resident shared provider invocation fence", () => {
	it("preserves ordinary unbound SDK behavior and admits exact authorized shared invocation", async () => {
		const { runtime, calls } = await fixture();
		expect((await runtime.completeSimple(model, context)).stopReason).toBe("stop");
		const checks: SharedProviderInvocation[] = [];
		runtime.bindSharedInvocationFence(model, (event) => {
			checks.push(event);
			return true;
		});
		expect((await runtime.completeSimple(model, context)).stopReason).toBe("stop");
		expect(calls).toEqual(["owned", "owned"]);
		expect(checks.map((x) => [x.stage, x.model, x.operation])).toEqual([
			["prepare", "owned", "streamSimple"],
			["invoke", "owned", "streamSimple"],
		]);
		expect(() => runtime.bindSharedInvocationFence(model, () => true)).toThrow("already bound");
	});

	it("refuses model or provider drift before any owner check or dispatch", async () => {
		const { runtime, calls } = await fixture();
		let checks = 0;
		runtime.bindSharedInvocationFence(model, () => {
			checks++;
			return true;
		});
		for (const wrong of [
			{ ...model, id: "wrong" },
			{ ...model, provider: "wrong" },
		]) {
			expect((await runtime.completeSimple(wrong, context)).stopReason).toBe("error");
		}
		expect(checks).toBe(0);
		expect(calls).toEqual([]);
	});

	it("refuses revocation during asynchronous request preparation", async () => {
		const { runtime, calls } = await fixture();
		let admitted = true;
		runtime.bindSharedInvocationFence(model, () => admitted);
		const result = await runtime.completeSimple(model, context, {
			async transformHeaders(headers) {
				admitted = false;
				await Promise.resolve();
				return headers;
			},
		});
		expect(result.stopReason).toBe("error");
		expect(calls).toEqual([]);
	});

	it("fails closed when authority denies or throws", async () => {
		for (const authorize of [
			() => false,
			() => {
				throw new Error("owner unavailable");
			},
		]) {
			const { runtime, calls } = await fixture();
			runtime.bindSharedInvocationFence(model, authorize);
			expect((await runtime.completeSimple(model, context)).stopReason).toBe("error");
			expect(calls).toEqual([]);
		}
	});
});
