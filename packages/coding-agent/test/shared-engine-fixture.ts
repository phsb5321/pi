import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { expect } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { SharedSeatOptions } from "../src/core/shared-session-engine-factory.ts";

export const provider = "shared-engine-fixture";
const model: Model<"openai-completions"> = {
	id: "fixture-model",
	name: "Fixture",
	provider,
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 64000,
	maxTokens: 1024,
};
export function createEngineFixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-shared-engine-"));
	const calls: string[] = [];
	function answer(text: string) {
		const message = fauxAssistantMessage(text);
		return { ...message, api: model.api, provider, model: model.id, usage: structuredClone(message.usage) };
	}
	async function runtimeFor(auth: AuthStorage, record: (seat: string, key: string | undefined) => void) {
		const runtime = await ModelRuntime.create({
			credentials: auth,
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		runtime.registerProvider(provider, {
			api: model.api,
			baseUrl: model.baseUrl,
			models: [
				{
					id: model.id,
					name: model.name,
					reasoning: false,
					input: ["text"],
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
				},
			],
			streamSimple: (_requestModel, _context, options) => {
				const seat = options?.headers?.["x-fixture-seat"] ?? "missing";
				record(seat, options?.apiKey);
				const stream = createAssistantMessageEventStream();
				stream.end(answer(seat));
				return stream;
			},
		});
		return runtime;
	}
	async function makeRuntime() {
		const auth = AuthStorage.inMemory();
		await auth.modify(provider, async () => ({ type: "api_key", key: "fixture-only" }));
		return runtimeFor(auth, (seat) => calls.push(seat));
	}
	async function optionsFor(name: string): Promise<SharedSeatOptions> {
		const cwd = join(root, name);
		const agentDir = join(cwd, "agent");
		mkdirSync(agentDir, { recursive: true });
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
		const sessionManager = SessionManager.inMemory(cwd);
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noThemes: true,
			noPromptTemplates: true,
			extensionFactories: [
				(pi) => {
					expect(pi.getCwd()).toBe(cwd);
					pi.registerProvider(provider, { headers: { "x-fixture-seat": name } });
				},
			],
		});
		await resourceLoader.reload();
		expect(resourceLoader.getExtensions().errors).toEqual([]);
		return {
			seatId: name,
			cwd,
			agentDir,
			model,
			thinkingLevel: "off",
			sessionManager,
			settingsManager,
			resourceLoader,
			createModelRuntime: makeRuntime,
		};
	}
	return { root, calls, optionsFor, runtimeFor, makeRuntime, model, answer };
}
