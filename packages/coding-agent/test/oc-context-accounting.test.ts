import { describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import defaultContextAccountingExtension, {
	createContextAccountingExtension,
	DEFAULT_CONTEXT_WINDOW,
	estimateTokens,
	IMAGE_BLOCK_TOKEN_ESTIMATE,
	summarizeContextUsage,
} from "../src/extensions/context-accounting/index.ts";

type AnyHandler = (event: never, ctx: never) => unknown;

interface MockCommand {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

interface MockPi {
	pi: Record<string, unknown>;
	flags: Map<string, { description?: string; type: string; default?: unknown }>;
	flagValues: Map<string, boolean | string>;
	handlers: Map<string, AnyHandler[]>;
	commands: Map<string, MockCommand>;
	tools: unknown[];
	events: string[];
}

function createMockPi(factory: ExtensionFactory, flags: Record<string, boolean | string> = {}): MockPi {
	const mock: MockPi = {
		pi: {},
		flags: new Map(),
		flagValues: new Map(Object.entries(flags)),
		handlers: new Map(),
		commands: new Map(),
		tools: [],
		events: [],
	};
	const registerFlag = (name: string, opts: { description?: string; type: string; default?: unknown }) => {
		mock.flags.set(name, opts);
		const flagDefault = opts.default;
		if (flagDefault !== undefined && (typeof flagDefault === "boolean" || typeof flagDefault === "string")) {
			mock.flagValues.set(name, flagDefault);
		}
	};
	const getFlag = (name: string) => mock.flagValues.get(name);
	const handlersFor = (event: string): AnyHandler[] => {
		const existing = mock.handlers.get(event);
		if (existing) return existing;
		const created: AnyHandler[] = [];
		mock.handlers.set(event, created);
		return created;
	};
	const onEvent = (event: string, handler: AnyHandler) => {
		mock.events.push(event);
		handlersFor(event).push(handler);
		return () => {};
	};
	const pi = {
		registerFlag,
		getFlag,
		on: onEvent,
		registerCommand(name: string, def: MockCommand) {
			mock.commands.set(name, def);
		},
		registerTool(def: unknown) {
			mock.tools.push(def);
		},
	};
	mock.pi = pi;
	factory(pi as never);
	return mock;
}

interface MockCtxOptions {
	entries?: unknown[];
	modelContextWindow?: number | undefined;
}

function createMockCtx(opts: MockCtxOptions = {}) {
	const notifications: Array<{ message: string; type?: string }> = [];
	return {
		ctx: {
			model: opts.modelContextWindow !== undefined ? { contextWindow: opts.modelContextWindow } : undefined,
			sessionManager: {
				getBranch: () => opts.entries ?? [],
			},
			ui: {
				notify(message: string, type?: string) {
					notifications.push({ message, type });
				},
			},
		},
		notifications,
	};
}

function textMessage(role: string, charLength: number) {
	return { role, content: "a".repeat(charLength) };
}

async function runBeforeAgentStart(
	mock: MockPi,
	ctx: unknown,
	systemPrompt = "BASE PROMPT",
): Promise<{ systemPrompt?: string } | undefined> {
	const handlers = mock.handlers.get("before_agent_start") ?? [];
	let result: { systemPrompt?: string } | undefined;
	for (const handler of handlers) {
		const res = (await handler({ type: "before_agent_start", systemPrompt } as never, ctx as never)) as
			| { systemPrompt?: string }
			| undefined;
		if (res) result = res;
	}
	return result;
}

describe("estimateTokens", () => {
	it("computes ceil(chars / 4) for strings", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("abcd")).toBe(1);
		expect(estimateTokens("abcde")).toBe(2);
		expect(estimateTokens("a".repeat(400))).toBe(100);
	});

	it("handles text block arrays and mixed arrays", () => {
		expect(
			estimateTokens([
				{ type: "text", text: "abcd" },
				{ type: "text", text: "abcde" },
			]),
		).toBe(3);
		expect(estimateTokens([{ type: "text", text: "hello world" }])).toBe(3);
	});

	it("charges ~1500 tokens per image block", () => {
		expect(estimateTokens([{ type: "image", data: "abc", mimeType: "image/png" }])).toBe(IMAGE_BLOCK_TOKEN_ESTIMATE);
		expect(estimateTokens([{ type: "image" }, { type: "image" }, { type: "text", text: "1234" }])).toBe(3_001);
	});

	it("handles null, undefined, numbers and objects deterministically", () => {
		expect(estimateTokens(null)).toBe(0);
		expect(estimateTokens(undefined)).toBe(0);
		expect(estimateTokens(12345678)).toBe(2);
		const obj = { type: "toolCall", name: "read", arguments: { path: "foo.ts" } };
		expect(estimateTokens(obj)).toBe(Math.ceil(JSON.stringify(obj).length / 4));
	});
});

describe("summarizeContextUsage", () => {
	it("sums token estimates and computes percent and remaining", () => {
		const summary = summarizeContextUsage(
			[
				{ role: "user", content: "a".repeat(400) }, // 100
				{ role: "assistant", content: [{ type: "text", text: "b".repeat(800) }] }, // 200
			],
			10_000,
		);
		expect(summary.estimatedTokens).toBe(300);
		expect(summary.contextWindow).toBe(10_000);
		expect(summary.percentUsed).toBeCloseTo(3);
		expect(summary.remainingTokens).toBe(9_700);
	});

	it("attributes tokens into user, assistant, toolResult, and other buckets", () => {
		const summary = summarizeContextUsage(
			[
				{ role: "user", content: "a".repeat(40) }, // 10
				{ role: "assistant", content: "b".repeat(80) }, // 20
				{ role: "toolResult", content: "c".repeat(120) }, // 30
				{ role: "custom", content: "d".repeat(200) }, // 50
			],
			1_000,
		);
		expect(summary.byRole).toEqual({ user: 10, assistant: 20, toolResult: 30, other: 50 });
		expect(summary.estimatedTokens).toBe(110);
	});

	it("flags exact 70% soft threshold and 69.99% below it", () => {
		const at70 = summarizeContextUsage([textMessage("user", 70_000 * 4)], 100_000);
		expect(at70.percentUsed).toBe(70);
		expect(at70.aboveSoftThreshold).toBe(true);
		expect(at70.aboveHardThreshold).toBe(false);

		const at6999 = summarizeContextUsage([textMessage("user", 69_990 * 4)], 100_000);
		expect(at6999.percentUsed).toBeCloseTo(69.99);
		expect(at6999.aboveSoftThreshold).toBe(false);
	});

	it("flags exact 85% hard threshold and 84.99% below it", () => {
		const at85 = summarizeContextUsage([textMessage("user", 85_000 * 4)], 100_000);
		expect(at85.percentUsed).toBe(85);
		expect(at85.aboveHardThreshold).toBe(true);

		const at8499 = summarizeContextUsage([textMessage("user", 84_990 * 4)], 100_000);
		expect(at8499.percentUsed).toBeCloseTo(84.99);
		expect(at8499.aboveHardThreshold).toBe(false);
	});

	it("caps percentUsed at 10000 when far over window and clamps remainingTokens at 0", () => {
		const over = summarizeContextUsage([textMessage("user", 1_600_000)], 100_000);
		expect(over.percentUsed).toBe(400);
		expect(over.remainingTokens).toBe(0);

		const wayOver = summarizeContextUsage([textMessage("user", 40_000_000)], 100_000);
		expect(wayOver.percentUsed).toBe(10_000);
		expect(wayOver.aboveHardThreshold).toBe(true);
	});

	it("handles empty messages and zero/negative window safely", () => {
		const empty = summarizeContextUsage([], 0);
		expect(empty.estimatedTokens).toBe(0);
		expect(empty.percentUsed).toBe(0);
		expect(empty.remainingTokens).toBe(0);
		expect(empty.aboveSoftThreshold).toBe(false);
	});
});

describe("createContextAccountingExtension registration and hooks", () => {
	it("exports a default factory and registers the flag without a default, command, and no tools", () => {
		const mock = createMockPi(defaultContextAccountingExtension);
		const flag = mock.flags.get("context-accounting");
		expect(flag?.type).toBe("boolean");
		expect(flag?.default).toBeUndefined();
		expect(mock.commands.has("context")).toBe(true);
		expect(mock.tools).toEqual([]);
		expect(mock.events.every((e) => e === "before_agent_start")).toBe(true);
	});

	it("does not change systemPrompt when flag is off even above threshold", async () => {
		const mock = createMockPi(createContextAccountingExtension({ contextWindow: 1_000 }));
		const { ctx } = createMockCtx({ entries: [{ type: "message", message: textMessage("user", 3_600) }] });
		const result = await runBeforeAgentStart(mock, ctx);
		expect(result).toBeUndefined();
	});

	it("appends advisory to systemPrompt when flag is on above soft threshold", async () => {
		const mock = createMockPi(createContextAccountingExtension(), { "context-accounting": true });
		// 73,400 tokens out of 102,400 -> ~72%
		const { ctx } = createMockCtx({
			modelContextWindow: 102_400,
			entries: [{ type: "message", message: textMessage("user", 73_400 * 4) }],
		});
		const result = await runBeforeAgentStart(mock, ctx, "BASE");
		expect(result?.systemPrompt).toContain("BASE");
		expect(result?.systemPrompt).toContain(
			"[context-accounting] ~72% of context window estimated used (73,400 / 102,400 tokens). Prefer targeted reads and concise outputs.",
		);
	});

	it("does not append advisory when flag is on below soft threshold", async () => {
		const mock = createMockPi(createContextAccountingExtension({ contextWindow: 100_000 }), {
			"context-accounting": true,
		});
		const { ctx } = createMockCtx({
			entries: [{ type: "message", message: textMessage("user", 69_990 * 4) }],
		});
		expect(await runBeforeAgentStart(mock, ctx)).toBeUndefined();
	});

	it("respects custom softThreshold option", async () => {
		const mock = createMockPi(createContextAccountingExtension({ contextWindow: 100_000, softThreshold: 50 }), {
			"context-accounting": true,
		});
		const { ctx } = createMockCtx({
			entries: [{ type: "message", message: textMessage("assistant", 60_000 * 4) }],
		});
		expect((await runBeforeAgentStart(mock, ctx))?.systemPrompt).toContain("[context-accounting]");
	});

	it("does not append when contextWindow is unknown or entries have no usage", async () => {
		const mock = createMockPi(createContextAccountingExtension(), { "context-accounting": true });
		const { ctx } = createMockCtx({ entries: [{ type: "message", message: textMessage("user", 100_000) }] });
		expect(await runBeforeAgentStart(mock, ctx)).toBeUndefined();
	});

	it("handles bare messages as well as { type: 'message', message } entries in branch", async () => {
		const mock = createMockPi(createContextAccountingExtension({ contextWindow: 100 }), {
			"context-accounting": true,
		});
		const { ctx } = createMockCtx({
			entries: [
				{ type: "message", message: textMessage("user", 160) }, // 40 tokens
				textMessage("assistant", 160), // 40 tokens (bare)
				{ type: "thinking_level_change", level: "low" }, // ignored
			],
		});
		expect((await runBeforeAgentStart(mock, ctx))?.systemPrompt).toContain("(80 / 100 tokens)");
	});

	it("/context notifies formatted usage breakdown using model contextWindow and works with flag off", async () => {
		const mock = createMockPi(createContextAccountingExtension());
		const command = mock.commands.get("context");
		expect(command).toBeDefined();
		const { ctx, notifications } = createMockCtx({
			modelContextWindow: 10_000,
			entries: [
				{ type: "message", message: textMessage("user", 4_000) }, // 1,000
				{ type: "message", message: textMessage("assistant", 4_000) }, // 1,000
				textMessage("toolResult", 8_000), // 2,000
			],
		});
		await command?.handler("", ctx);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.type).toBe("info");
		expect(notifications[0]?.message).toContain("4,000 / 10,000 tokens (40.0%");
		expect(notifications[0]?.message).toContain("user 1,000");
		expect(notifications[0]?.message).toContain("assistant 1,000");
		expect(notifications[0]?.message).toContain("toolResult 2,000");
	});

	it("/context falls back to options.contextWindow then default 200000, and handles empty branch", async () => {
		const mockOpt = createMockPi(createContextAccountingExtension({ contextWindow: 50_000 }));
		const ctxOpt = createMockCtx({ modelContextWindow: undefined, entries: [] });
		await mockOpt.commands.get("context")?.handler("", ctxOpt.ctx);
		expect(ctxOpt.notifications[0]?.message).toContain(`0 / 50,000 tokens`);

		const mockDefault = createMockPi(createContextAccountingExtension());
		const ctxDef = createMockCtx({ modelContextWindow: undefined, entries: [] });
		await mockDefault.commands.get("context")?.handler("", ctxDef.ctx);
		expect(ctxDef.notifications[0]?.message).toContain(
			`0 / ${DEFAULT_CONTEXT_WINDOW.toLocaleString("en-US")} tokens`,
		);
	});

	it("/context warns when usage is above hard threshold", async () => {
		const mock = createMockPi(createContextAccountingExtension());
		const { ctx, notifications } = createMockCtx({
			modelContextWindow: 100_000,
			entries: [{ type: "message", message: textMessage("user", 90_000 * 4) }],
		});
		await mock.commands.get("context")?.handler("", ctx);
		expect(notifications[0]?.type).toBe("warning");
	});
});
