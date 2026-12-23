import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { type FetchFunction, sharedFetchFor } from "../src/sharing/fetch-coalesce.ts";
import { textArenaStats } from "../src/sharing/text-arena.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

describe("sharing in an agent session", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	const model: Model<Api> = {
		id: "capture-model",
		name: "Capture Model",
		api: "anthropic-messages",
		provider: "capture-provider",
		baseUrl: "https://capture.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	};
	/** An API that Pi does not know, and Bedrock's, which fails a request that brings a fetch of its own. */
	const extensionModel: Model<Api> = { ...model, api: "an-extension-api", provider: "extension-provider" };
	const bedrockModel: Model<Api> = { ...model, api: "bedrock-converse-stream", provider: "bedrock-provider" };

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-sharing-wiring-"));
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		for (const name of ["PI_SHARED_FETCH", "PI_SHARED_TEXT_ARENA", "PI_SHARED_HOST_PACKAGE"]) {
			vi.stubEnv(name, undefined);
		}
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function doneStream() {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const stream = createAssistantMessageEventStream();
		stream.end(message);
		return stream;
	}

	/** A session whose providers answer "ok" at once and record the options of every request. */
	async function createSession() {
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		const captured = [model, extensionModel, bedrockModel];
		for (const provider of [...captured.map((entry) => entry.provider), "amazon-bedrock"]) {
			await authStorage.modify(provider, async () => ({ type: "api_key", key: "test-api-key" }));
		}
		const modelRegistry = await createModelRegistry(authStorage, join(agentDir, "models.json"));
		const requests: (SimpleStreamOptions | undefined)[] = [];
		for (const { provider, api } of captured) {
			modelRegistry.registerProvider(provider, {
				api,
				streamSimple: (_model, _context, options) => {
					requests.push(options);
					return doneStream();
				},
			});
		}
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			modelRuntime: getModelRuntime(modelRegistry),
			settingsManager: SettingsManager.inMemory({}),
			sessionManager: SessionManager.inMemory(cwd),
		});
		return {
			session,
			requests,
			dispose: () => {
				session.dispose();
				for (const { provider } of captured) modelRegistry.unregisterProvider(provider);
			},
		};
	}

	it("gives every model request the one sharing fetch of its fetch", async () => {
		const fixture = await createSession();
		try {
			const own: FetchFunction = async () => new Response("unused");
			const context = normalizeContext({ messages: [] });
			await (await fixture.session.agent.streamFunction(model, context, {})).result();
			await (await fixture.session.agent.streamFunction(model, context, { fetch: own })).result();
			await (await fixture.session.agent.streamFunction(model, context, { fetch: sharedFetchFor(own) })).result();

			expect(fixture.requests).toHaveLength(3);
			expect(fixture.requests[0]?.fetch).toBe(sharedFetchFor(globalThis.fetch));
			expect(fixture.requests[1]?.fetch).toBe(sharedFetchFor(own));
			expect(fixture.requests[1]?.fetch).not.toBe(own);
			expect(fixture.requests[2]?.fetch).toBe(sharedFetchFor(own));
		} finally {
			fixture.dispose();
		}
	});

	it("leaves the fetch alone for an API that may not send with the one it is given", async () => {
		const fixture = await createSession();
		try {
			const own: FetchFunction = async () => new Response("unused");
			const context = normalizeContext({ messages: [] });
			for (const other of [extensionModel, bedrockModel]) {
				await (await fixture.session.agent.streamFunction(other, context, {})).result();
				await (await fixture.session.agent.streamFunction(other, context, { fetch: own })).result();
			}

			expect(fixture.requests.map((options) => options?.fetch)).toEqual([undefined, own, undefined, own]);
		} finally {
			fixture.dispose();
		}
	});

	it("still reaches Amazon Bedrock, whose adapter fails a request with a fetch of its own", async () => {
		let hits = 0;
		const server = createServer((request, response) => {
			hits++;
			request.resume();
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ message: "the endpoint was reached" }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const fixture = await createSession();
		try {
			const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			const builtin = { ...bedrockModel, provider: "amazon-bedrock", baseUrl };
			const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
			const answer = await (
				await fixture.session.agent.streamFunction(builtin, context, {
					env: { AWS_BEDROCK_FORCE_HTTP1: "1" },
					maxRetries: 0,
				})
			).result();

			expect(answer.errorMessage).toContain("the endpoint was reached");
			expect(hits).toBe(1);
		} finally {
			fixture.dispose();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("shares the long texts of a session's messages and lets go of them when the session is disposed", async () => {
		vi.stubEnv("PI_SHARED_TEXT_ARENA", "1");
		const prompt = `Summarize this:\n${"lorem ipsum dolor sit amet ".repeat(60)}`;
		const fixture = await createSession();
		try {
			await fixture.session.prompt(prompt);

			expect(fixture.requests).toHaveLength(1);
			expect(textArenaStats().sessions).toBe(1);
			expect(textArenaStats().entries).toBeGreaterThan(0);
			// The transcript is what it was.
			const user = fixture.session.messages.find((message) => message.role === "user");
			expect(user).toMatchObject({ content: [{ type: "text", text: prompt }] });
		} finally {
			fixture.dispose();
		}
		expect(textArenaStats()).toMatchObject({ sessions: 0, entries: 0, references: 0 });
	});

	it("leaves the arena alone when it is off", async () => {
		const fixture = await createSession();
		try {
			await fixture.session.prompt("lorem ipsum dolor sit amet ".repeat(60));

			expect(fixture.requests).toHaveLength(1);
			expect(textArenaStats()).toMatchObject({ sessions: 0, entries: 0 });
		} finally {
			fixture.dispose();
		}
	});
});
