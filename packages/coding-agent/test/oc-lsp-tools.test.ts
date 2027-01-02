/** The LSP extension: its tools in a session, and the diagnostics note it appends after edits. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
	ToolResultEvent,
	ToolResultEventResult,
} from "../src/core/extensions/types.ts";
import type { LspServerConfig } from "../src/extensions/lsp/client.ts";
import { createLspExtension, type LspExtensionOptions } from "../src/extensions/lsp/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./suite/harness.ts";

function trackDir(dirs: string[], prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

const MOCK_SERVER = fileURLToPath(new URL("./fixtures/mock-lsp-server.mjs", import.meta.url));

function mockServer(flags: string[] = []): LspServerConfig {
	return { id: "mock", command: process.execPath, args: [MOCK_SERVER, ...flags], extensions: [".foo"] };
}

function lspOptions(root: string, overrides: LspExtensionOptions = {}): LspExtensionOptions {
	return {
		servers: [mockServer()],
		root,
		initializeTimeoutMs: 5_000,
		requestTimeoutMs: 5_000,
		diagnosticsTimeoutMs: 5_000,
		...overrides,
	};
}

type ToolResultHandler = (event: ToolResultEvent, ctx: ExtensionContext) => Promise<ToolResultEventResult | undefined>;

/** The extension loaded against a stub API, so the flag and the handlers can be driven directly. */
function loadExtension(options: LspExtensionOptions, flagValue?: boolean) {
	const tools = new Map<string, ToolDefinition<any, any>>();
	const handlers = new Map<string, unknown>();
	const flags: string[] = [];
	const pi = {
		getCwd: () => options.root ?? process.cwd(),
		registerFlag: (name: string) => {
			flags.push(name);
		},
		getFlag: () => flagValue,
		registerTool: (tool: ToolDefinition<any, any>) => {
			tools.set(tool.name, tool);
		},
		on: (event: string, handler: unknown) => {
			handlers.set(event, handler);
			return () => {};
		},
	} as unknown as ExtensionAPI;
	createLspExtension(options)(pi);
	const root = options.root ?? process.cwd();
	return {
		tools,
		flags,
		toolResult: handlers.get("tool_result") as ToolResultHandler,
		shutdown: handlers.get("session_shutdown") as () => Promise<void>,
		ctx: { cwd: root, signal: undefined } as unknown as ExtensionContext,
		toolCtx: { cwd: root } as unknown as ExtensionToolContext,
	};
}

function toolResultEvent(
	toolName: string,
	input: Record<string, unknown>,
	options: { details?: unknown; isError?: boolean } = {},
): ToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "call-1",
		toolName,
		input,
		content: [{ type: "text", text: "edited" }],
		isError: options.isError ?? false,
		details: options.details,
	};
}

function resultText(result: ToolResultEventResult | undefined): string {
	if (!result?.content) return "";
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

describe("LSP extension registration and after-edit diagnostics", () => {
	const dirs: string[] = [];
	const loaded: Array<{ shutdown: () => Promise<void> }> = [];

	afterEach(async () => {
		const toStop = loaded.splice(0, loaded.length).reverse();
		await Promise.allSettled(toStop.map((item) => item.shutdown()));
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function workspace(): string {
		return trackDir(dirs, "lsp-ext-");
	}

	function load(options: LspExtensionOptions, flagValue?: boolean) {
		const extension = loadExtension(options, flagValue);
		loaded.push(extension);
		return extension;
	}

	it("registers the lsp flag and three tools, all inactive", () => {
		const { tools, flags } = load(lspOptions(workspace()));
		expect(flags).toEqual(["lsp"]);
		expect([...tools.keys()].sort()).toEqual(["lsp_definition", "lsp_diagnostics", "lsp_hover"]);
		for (const tool of tools.values()) expect(tool.defaultActive).toBe(false);
	});

	it("does nothing on an edit while the flag is unset", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "ERROR: boom\n");
		const { toolResult, ctx } = load(lspOptions(root));
		expect(await toolResult(toolResultEvent("edit", { path: "a.foo" }), ctx)).toBeUndefined();
	});

	it("appends the note when the lsp flag is set", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "fine\nERROR: boom\n");
		const { toolResult, ctx } = load(lspOptions(root), true);
		const result = await toolResult(toolResultEvent("edit", { path: "a.foo" }), ctx);
		const note = `[LSP diagnostics]\n${join(root, "a.foo")}:2:1 [error] MOCK1 boom`;
		expect(resultText(result)).toBe(`edited\n\n${note}`);
		// The tool's own content is kept in front of the note.
		expect(result?.content?.length).toBe(2);
	});

	it("appends the note for autoDiagnosticsAfterEdit without the flag", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "WARN: slow\n");
		const { toolResult, ctx } = load(lspOptions(root, { autoDiagnosticsAfterEdit: true }));
		const result = await toolResult(toolResultEvent("write", { path: "a.foo" }), ctx);
		expect(resultText(result)).toContain("[warning] MOCK2 slow");
	});

	it("leaves a clean edit alone", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "all good\n");
		const { toolResult, ctx } = load(lspOptions(root, { autoDiagnosticsAfterEdit: true }));
		expect(await toolResult(toolResultEvent("edit", { path: "a.foo" }), ctx)).toBeUndefined();
	});

	it("ignores diagnostics below minSeverity", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "HINT: tidy up\n");
		const { toolResult, ctx } = load(lspOptions(root, { autoDiagnosticsAfterEdit: true }));
		expect(await toolResult(toolResultEvent("edit", { path: "a.foo" }), ctx)).toBeUndefined();
		const reporting = load(lspOptions(root, { autoDiagnosticsAfterEdit: true, minSeverity: 4 }));
		const event = toolResultEvent("edit", { path: "a.foo" });
		expect(resultText(await reporting.toolResult(event, reporting.ctx))).toContain("[hint] MOCK4 tidy up");
	});

	it("ignores failed calls and tools that do not change files", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "ERROR: boom\n");
		const { toolResult, ctx } = load(lspOptions(root, { autoDiagnosticsAfterEdit: true }));
		const failed = toolResultEvent("edit", { path: "a.foo" }, { isError: true });
		expect(await toolResult(failed, ctx)).toBeUndefined();
		expect(await toolResult(toolResultEvent("bash", { command: "ls" }), ctx)).toBeUndefined();
		expect(await toolResult(toolResultEvent("edit", {}), ctx)).toBeUndefined();
	});

	it("reports every file a patch touched", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "ERROR: first\n");
		writeFileSync(join(root, "b.foo"), "ERROR: second\n");
		const { toolResult, ctx } = load(lspOptions(root, { autoDiagnosticsAfterEdit: true }));
		const details = { files: [{ path: "b.foo" }, "a.foo"] };
		const event = toolResultEvent("patch", { path: "a.foo" }, { details });
		const text = resultText(await toolResult(event, ctx));
		expect(text).toContain(`${join(root, "a.foo")}:1:1 [error] MOCK1 first`);
		expect(text).toContain(`${join(root, "b.foo")}:1:1 [error] MOCK1 second`);
	});

	it("reports the files of the session when lsp_diagnostics gets no paths", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "ERROR: tracked\n");
		const { tools, toolResult, ctx, toolCtx } = load(lspOptions(root));
		const diagnostics = tools.get("lsp_diagnostics");
		if (!diagnostics) throw new Error("lsp_diagnostics was not registered");

		const before = await diagnostics.execute("call-0", {}, undefined, undefined, toolCtx);
		expect(before.content).toEqual([{ type: "text", text: "No files to check" }]);

		// The flag is unset, so the edit appends nothing but is still remembered.
		expect(await toolResult(toolResultEvent("edit", { path: "a.foo" }), ctx)).toBeUndefined();
		const after = await diagnostics.execute("call-1", {}, undefined, undefined, toolCtx);
		expect(getMessageText(after)).toContain("[error] MOCK1 tracked");
	});

	it("starts fresh servers after session_shutdown", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "ERROR: boom\n");
		const { tools, shutdown, toolCtx } = load(lspOptions(root));
		const diagnostics = tools.get("lsp_diagnostics");
		if (!diagnostics) throw new Error("lsp_diagnostics was not registered");
		const args = { paths: ["a.foo"] };
		expect(getMessageText(await diagnostics.execute("1", args, undefined, undefined, toolCtx))).toContain("boom");
		await shutdown();
		expect(getMessageText(await diagnostics.execute("2", args, undefined, undefined, toolCtx))).toContain("boom");
	});
});

describe("LSP tools in a session", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			const harness = harnesses.pop();
			if (!harness) continue;
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function workspace(): string {
		return trackDir(dirs, "lsp-session-");
	}

	/** An `edit` stand-in that writes the file, so the after-edit hook has something to report on. */
	function editTool(root: string): AgentTool<any> {
		return {
			name: "edit",
			label: "edit",
			description: "Write text to a file",
			parameters: Type.Object({ path: Type.String(), content: Type.String() }),
			execute: async (_toolCallId, params: { path: string; content: string }) => {
				writeFileSync(resolve(root, params.path), params.content);
				return { content: [{ type: "text", text: `wrote ${params.path}` }], details: undefined };
			},
		};
	}

	async function harnessWith(root: string, options: LspExtensionOptions, activeTools: string[]): Promise<Harness> {
		const harness = await createHarness({
			cwd: root,
			tools: [editTool(root)],
			initialActiveToolNames: activeTools,
			extensionFactories: [{ factory: createLspExtension(lspOptions(root, options)) }],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return harness;
	}

	it("reports diagnostics through lsp_diagnostics", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "fine\nERROR: broken here\n");
		const harness = await harnessWith(root, {}, ["lsp_diagnostics"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("lsp_diagnostics", { paths: ["a.foo"] })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("check it");
		const result = getToolResult(harness, "lsp_diagnostics");
		expect(result.isError).toBeFalsy();
		expect(getMessageText(result)).toBe(`${join(root, "a.foo")}:2:1 [error] MOCK1 broken here`);
	});

	it("says so when a file is clean and when no server handles it", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "all good\n");
		writeFileSync(join(root, "a.bar"), "ERROR: not checked\n");
		const harness = await harnessWith(root, {}, ["lsp_diagnostics"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("lsp_diagnostics", { paths: ["a.foo", "a.bar"] })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("check it");
		const text = getMessageText(getToolResult(harness, "lsp_diagnostics"));
		expect(text).toBe(`No diagnostics reported\nNo language server handled: ${join(root, "a.bar")}`);
	});

	it("answers lsp_hover and lsp_definition", async () => {
		const root = workspace();
		writeFileSync(join(root, "a.foo"), "body\n");
		const harness = await harnessWith(root, {}, ["lsp_hover", "lsp_definition"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("lsp_hover", { path: "a.foo", line: 2, character: 3 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("lsp_definition", { path: "a.foo", line: 2, character: 3 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("inspect it");
		expect(getMessageText(getToolResult(harness, "lsp_hover"))).toBe("mock hover 2:3 in a.foo");
		expect(getMessageText(getToolResult(harness, "lsp_definition"))).toBe(`${join(root, "a.foo")}:5:3`);
	});

	it("appends diagnostics to the edit that caused them", async () => {
		const root = workspace();
		const harness = await harnessWith(root, { autoDiagnosticsAfterEdit: true }, ["edit"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("edit", { path: "a.foo", content: "ERROR: introduced\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("edit it");
		const text = getMessageText(getToolResult(harness, "edit"));
		expect(text).toContain("wrote a.foo");
		expect(text).toContain("[LSP diagnostics]");
		expect(text).toContain("[error] MOCK1 introduced");
	});

	it("leaves a clean edit's result untouched", async () => {
		const root = workspace();
		const harness = await harnessWith(root, { autoDiagnosticsAfterEdit: true }, ["edit"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("edit", { path: "a.foo", content: "all good\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("edit it");
		const result = getToolResult(harness, "edit");
		expect(result.content).toEqual([{ type: "text", text: "wrote a.foo" }]);
	});

	it("adds nothing when neither the flag nor autoDiagnosticsAfterEdit is set", async () => {
		const root = workspace();
		const harness = await harnessWith(root, {}, ["edit"]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("edit", { path: "a.foo", content: "ERROR: ignored\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("edit it");
		expect(getToolResult(harness, "edit").content).toEqual([{ type: "text", text: "wrote a.foo" }]);
	});
});
