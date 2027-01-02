import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import sessionTimelineExtension, {
	buildTimeline,
	createSessionTimelineExtension,
	renderTimelineMarkdown,
} from "../src/extensions/session-timeline/index.ts";

interface RegisteredTool {
	name: string;
	defaultActive?: boolean;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean }>;
}

interface RegisteredCommand {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

function makeMockPi() {
	const tools: RegisteredTool[] = [];
	const commands = new Map<string, RegisteredCommand>();
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		registerCommand: (name: string, command: RegisteredCommand) => commands.set(name, command),
	} as unknown as ExtensionAPI;
	return { pi, tools, commands };
}

function makeContext(entries: unknown[]) {
	return {
		sessionManager: { getBranch: () => entries },
		ui: { notify: vi.fn() },
	} as unknown as ExtensionContext & { ui: { notify: ReturnType<typeof vi.fn> } };
}

describe("buildTimeline", () => {
	it("aggregates prompts, edits, bash calls, tool usage, errors, and compactions", () => {
		const entries = [
			{ type: "message", message: { role: "user", content: "  First prompt\nsecond line", timestamp: 100 } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "working" },
						{ type: "toolCall", name: "read", arguments: { path: "a.ts" } },
						{ type: "toolCall", name: "edit", arguments: { path: "a.ts" } },
						{ type: "toolCall", name: "write", arguments: { path: "b.ts" } },
						{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
						{ type: "toolCall", name: "bash", arguments: { command: "pwd" } },
					],
				},
			},
			{ type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: [] } },
			{ type: "compaction", summary: "compact" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "Second prompt" }] } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", name: "patch", arguments: { path: "a.ts" } }],
				},
			},
		];

		const timeline = buildTimeline(entries);
		expect(timeline.userPrompts).toEqual([
			{ index: 1, preview: "First prompt", timestamp: 100 },
			{ index: 2, preview: "Second prompt" },
		]);
		expect(timeline.editedFiles).toEqual({ "a.ts": 2, "b.ts": 1 });
		expect(timeline.bashCommandCount).toBe(2);
		expect(timeline.toolCallCounts).toEqual({ read: 1, edit: 1, write: 1, bash: 2, patch: 1 });
		expect(timeline.errorToolResults).toBe(1);
		expect(timeline.compactions).toBe(1);
	});

	it("handles empty, malformed, and non-text entries gracefully", () => {
		expect(buildTimeline([])).toEqual({
			turnCount: 0,
			userPrompts: [],
			editedFiles: {},
			bashCommandCount: 0,
			toolCallCounts: {},
			errorToolResults: 0,
			compactions: 0,
		});
		const timeline = buildTimeline([
			null,
			undefined,
			42,
			{ type: "custom", customType: "note" },
			{ type: "message", message: { role: "user", content: "   \n " } },
			{ type: "message", message: { role: "user", content: "" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "toolCall" }, null] } },
		]);
		expect(timeline.userPrompts).toHaveLength(0);
		expect(timeline.toolCallCounts).toEqual({});
	});
});

describe("renderTimelineMarkdown", () => {
	it("renders summary, edited files, and capped prompts", () => {
		const markdown = renderTimelineMarkdown(
			{
				turnCount: 4,
				userPrompts: [
					{ index: 1, preview: "one" },
					{ index: 2, preview: "two" },
					{ index: 3, preview: "three" },
				],
				editedFiles: { "b.ts": 1, "a.ts": 3 },
				bashCommandCount: 2,
				toolCallCounts: { bash: 2 },
				errorToolResults: 1,
				compactions: 0,
			},
			2,
		);
		expect(markdown).toContain("## Session timeline");
		expect(markdown).toContain("**3** prompts");
		expect(markdown).toContain("- a.ts (3)");
		expect(markdown).toContain("- b.ts (1)");
		expect(markdown).toContain("1. one");
		expect(markdown).toContain("2. two");
		expect(markdown).not.toContain("3. three");
	});

	it("omits optional sections when empty", () => {
		const markdown = renderTimelineMarkdown(buildTimeline([]));
		expect(markdown).toContain("## Session timeline");
		expect(markdown).not.toContain("### Edited files");
		expect(markdown).not.toContain("### User prompts");
	});
});

describe("session-timeline extension", () => {
	it("registers an inactive-by-default tool and /timeline command", async () => {
		const { pi, tools, commands } = makeMockPi();
		createSessionTimelineExtension()(pi);

		expect(tools).toHaveLength(1);
		expect(tools[0]!.name).toBe("session_timeline");
		expect(tools[0]!.defaultActive).toBe(false);
		expect(commands.has("timeline")).toBe(true);

		const entries = [
			{ type: "message", message: { role: "user", content: "hello world" } },
			{
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
			},
		];
		const ctx = makeContext(entries);
		const result = await tools[0]!.execute("tc1", {}, undefined, undefined, ctx);
		expect(result.isError).toBeUndefined();
		expect(result.content[0]!.text).toContain("hello world");
		expect(result.content[0]!.text).toContain("bash commands");
		expect((result.details as { bashCommandCount: number }).bashCommandCount).toBe(1);

		await commands.get("timeline")!.handler("", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notify.mock.calls[0]![1]).toBe("info");
	});

	it("respects maxPrompts option and param override and default export", async () => {
		const { pi, tools } = makeMockPi();
		const factory = createSessionTimelineExtension({ maxPrompts: 1 });
		factory(pi);
		const entries = [
			{ type: "message", message: { role: "user", content: "first" } },
			{ type: "message", message: { role: "user", content: "second" } },
		];
		const ctx = makeContext(entries);
		const limited = await tools[0]!.execute("tc1", {}, undefined, undefined, ctx);
		expect(limited.content[0]!.text).toContain("1. first");
		expect(limited.content[0]!.text).not.toContain("2. second");

		const overridden = await tools[0]!.execute("tc2", { maxPrompts: 2 }, undefined, undefined, ctx);
		expect(overridden.content[0]!.text).toContain("2. second");

		const defaultTools: RegisteredTool[] = [];
		sessionTimelineExtension({
			registerTool: (t: RegisteredTool) => defaultTools.push(t),
			registerCommand: () => {},
		} as unknown as ExtensionAPI);
		expect(defaultTools).toHaveLength(1);
	});

	it("returns an error result when session lookup throws", async () => {
		const { pi, tools } = makeMockPi();
		createSessionTimelineExtension()(pi);
		const ctx = {
			sessionManager: {
				getBranch: () => {
					throw new Error("boom");
				},
			},
		};
		const result = await tools[0]!.execute("tc1", {}, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.content[0]!.text).toContain("boom");
	});
});
