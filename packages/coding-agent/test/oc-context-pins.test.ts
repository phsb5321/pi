import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import defaultContextPins, {
	addPin,
	type ContextPinsOptions,
	createContextPinsExtension,
	MAX_FILE_CHARS,
	MAX_PINS,
	MAX_TOTAL_CHARS,
	normalizePinInput,
	type Pin,
	removePin,
	renderPinsSection,
} from "../src/extensions/context-pins/index.ts";

type ToolExecute = (
	id: string,
	params: Record<string, unknown>,
) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
type Handler = (event: unknown, ctx: unknown) => unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

interface ToolDef {
	name: string;
	defaultActive?: boolean;
	parameters: unknown;
	execute: ToolExecute;
}

function makeMockPi(initialFlag?: boolean) {
	const flagOptions = new Map<string, { type: string; default?: unknown }>();
	const tools = new Map<string, ToolDef>();
	const commands = new Map<string, { handler: CommandHandler }>();
	const handlers = new Map<string, Handler[]>();
	const entries: Array<{ customType: string; data: { pins: Pin[] } }> = [];
	let flagValue: boolean | string | undefined = initialFlag;

	const pi = {
		registerFlag(name: string, opts: { type: string; default?: unknown }) {
			flagOptions.set(name, opts);
		},
		getFlag: () => flagValue,
		registerTool: (def: ToolDef) => tools.set(def.name, def),
		registerCommand: (name: string, def: { handler: CommandHandler }) => commands.set(name, def),
		on(event: string, fn: Handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
		appendEntry(customType: string, data: { pins: Pin[] }) {
			entries.push({ customType, data });
		},
	};

	function makeCtx(branch: unknown[] = []) {
		const notices: string[] = [];
		const ctx = {
			notices,
			ui: { notify: (msg: string) => notices.push(msg) },
			sessionManager: { getBranch: () => branch },
		};
		return ctx;
	}

	function makeBeforeEvent() {
		const sections: Record<string, string> = {};
		return { event: { systemPrompt: "base", systemPromptOptions: { sections } }, sections };
	}

	async function runHook(eventName: string, event: unknown, ctx: unknown) {
		for (const fn of handlers.get(eventName) ?? []) await fn(event, ctx);
	}

	async function runCommand(name: string, args: string, ctx: ReturnType<typeof makeCtx>) {
		await commands.get(name)?.handler(args, ctx);
	}

	async function callTool(name: string, params: Record<string, unknown>) {
		return tools.get(name)!.execute("tc-1", params);
	}

	function start(options: ContextPinsOptions = {}) {
		createContextPinsExtension(options)(pi as never);
	}

	function activateWithInitialFactory(options?: ContextPinsOptions) {
		createContextPinsExtension(options)(pi as never);
	}

	return {
		pi,
		handlers,
		flagOptions,
		tools,
		commands,
		entries,
		makeCtx,
		makeBeforeEvent,
		runHook,
		runCommand,
		callTool,
		start,
		activateWithInitialFactory,
		setFlag: (v: boolean | undefined) => {
			flagValue = v;
		},
	};
}

const tempDirs: string[] = [];

function makeTempFiles(files: Record<string, string>): string {
	const dir = mkdtempSync(path.join(tmpdir(), "oc-context-pins-"));
	tempDirs.push(dir);
	for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content, "utf8");
	return dir;
}

function customEntry(pins: unknown) {
	return { type: "custom", customType: "context-pins", data: { pins } };
}

afterEach(() => {
	while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("pure helpers", () => {
	it("default export is an ExtensionFactory function", () => {
		expect(typeof createContextPinsExtension).toBe("function");
		expect(typeof defaultContextPins).toBe("function");
	});

	it("normalizePinInput trims path and note and drops empty note", () => {
		expect(normalizePinInput("  src/a.ts  ", " why ")).toEqual({ path: "src/a.ts", note: "why" });
		expect(normalizePinInput("src/a.ts", "   ")).toEqual({ path: "src/a.ts" });
	});

	it("normalizePinInput rejects empty, whitespace, or non-string paths", () => {
		for (const bad of ["", "   ", undefined, 42]) expect(normalizePinInput(bad)).toBeUndefined();
	});

	it("addPin appends a new pin without mutating the input array", () => {
		const original: Pin[] = [{ path: "a.ts" }];
		const res = addPin(original, { path: "b.ts", note: "n" });
		expect(res).toEqual({ ok: true, pins: [{ path: "a.ts" }, { path: "b.ts", note: "n" }] });
		expect(original).toHaveLength(1);
	});

	it("addPin updates an existing pin's note instead of duplicating it", () => {
		const res = addPin([{ path: "a.ts", note: "old" }], { path: "a.ts", note: "new" });
		expect(res.ok && res.pins).toEqual([{ path: "a.ts", note: "new" }]);
	});

	it("addPin rejects exceeding 20 pins but allows updating at capacity", () => {
		const full = Array.from({ length: MAX_PINS }, (_, i) => ({ path: `f${i}.ts` }));
		expect(addPin(full, { path: "extra.ts" }).ok).toBe(false);
		expect(addPin(full, { path: "f0.ts", note: "still ok" }).ok).toBe(true);
	});

	it("removePin removes matching paths and reports misses", () => {
		expect(removePin([{ path: "a" }, { path: "b" }], "a")).toEqual({ pins: [{ path: "b" }], removed: true });
		expect(removePin([{ path: "a" }], "missing").removed).toBe(false);
	});

	it("renderPinsSection includes paths, notes, and file bodies", () => {
		const md = renderPinsSection([{ path: "a.ts", note: "entry", text: "export const a = 1;" }]);
		expect(md).toContain("### a.ts");
		expect(md).toContain("Note: entry");
		expect(md).toContain("export const a = 1;");
	});
});

describe("registration and commands", () => {
	it("registers boolean flag without default and inactive tools and three commands", () => {
		const m = makeMockPi();
		m.start();
		expect(m.flagOptions.get("context-pins")).toMatchObject({ type: "boolean" });
		expect(m.flagOptions.get("context-pins")?.default).toBeUndefined();
		expect([...m.tools.keys()]).toEqual(["pin_context", "unpin_context", "list_context_pins"]);
		for (const tool of m.tools.values()) expect(tool.defaultActive).toBe(false);
		expect([...m.commands.keys()]).toEqual(["pin", "unpin", "pins"]);
	});

	it("pin_context pins, persists via appendEntry, and list_context_pins reports it", async () => {
		const m = makeMockPi();
		m.start();
		const added = await m.callTool("pin_context", { path: "src/a.ts", note: "core" });
		expect(added.isError).toBeUndefined();
		expect(added.content[0].text).toContain("src/a.ts");
		expect(m.entries).toHaveLength(1);
		expect(m.entries[0]).toEqual({
			customType: "context-pins",
			data: { pins: [{ path: "src/a.ts", note: "core" }] },
		});
		const listed = await m.callTool("list_context_pins", {});
		expect(listed.content[0].text).toContain("1. src/a.ts — core");
	});

	it("tools return isError for empty paths and for exceeding 20 pins", async () => {
		const m = makeMockPi();
		m.start();
		expect((await m.callTool("pin_context", { path: "  " })).isError).toBe(true);
		expect((await m.callTool("unpin_context", { path: "" })).isError).toBe(true);
		for (let i = 0; i < 20; i++) await m.callTool("pin_context", { path: `file${i}.ts` });
		const overflow = await m.callTool("pin_context", { path: "one-too-many.ts" });
		expect(overflow.isError).toBe(true);
		expect(m.entries).toHaveLength(20);
	});

	it("unpin_context removes a pin and errors when pin is absent", async () => {
		const m = makeMockPi();
		m.start();
		await m.callTool("pin_context", { path: "a.ts" });
		const removed = await m.callTool("unpin_context", { path: "a.ts" });
		expect(removed.isError).toBeUndefined();
		expect(m.entries.at(-1)?.data.pins).toEqual([]);
		expect((await m.callTool("unpin_context", { path: "a.ts" })).isError).toBe(true);
	});

	it("/pin, /pins, and /unpin commands notify through ctx.ui.notify", async () => {
		const m = makeMockPi();
		m.start();
		const ctx = m.makeCtx();
		await m.runCommand("pin", "src/x.ts  important logic", ctx);
		await m.runCommand("pins", "", ctx);
		await m.runCommand("unpin", "src/x.ts", ctx);
		await m.runCommand("unpin", "src/x.ts", ctx);
		expect(ctx.notices[0]).toContain("Pinned src/x.ts");
		expect(ctx.notices[1]).toContain("1. src/x.ts — important logic");
		expect(ctx.notices[2]).toContain("Unpinned src/x.ts");
		expect(ctx.notices[3]).toContain("Pin not found");
	});

	it("commands tolerate a missing ui.notify without throwing", async () => {
		const m = makeMockPi();
		m.start();
		const bareCtx = { sessionManager: { getBranch: () => [] } };
		await m.commands.get("pin")!.handler("a.ts", bareCtx);
		await m.commands.get("pins")!.handler("", bareCtx);
	});

	it("session_start restores pins from the LAST matching custom entry and ignores others", async () => {
		const m = makeMockPi();
		m.start();
		const branch = [
			customEntry([{ path: "old.ts" }]),
			{ type: "custom", customType: "other-ext", data: { pins: [{ path: "other.ts" }] } },
			customEntry([{ path: "  new.ts ", note: " latest " }, { path: "new.ts" }, { path: "" }]),
		];
		await m.runHook("session_start", { type: "session_start" }, m.makeCtx(branch));
		const listed = await m.callTool("list_context_pins", {});
		expect(listed.content[0].text).toContain("1. new.ts — latest");
		expect(listed.content[0].text).not.toContain("old.ts");
		expect(listed.content[0].text).not.toContain("2.");
	});

	it("session_start with no context-pins entry resets pins to empty", async () => {
		const m = makeMockPi();
		m.start();
		await m.callTool("pin_context", { path: "pre.ts" });
		await m.runHook("session_start", {}, m.makeCtx([]));
		expect((await m.callTool("list_context_pins", {})).content[0].text).toBe("No context pins for this session.");
	});
});

describe("before_agent_start prompt injection", () => {
	it("returns undefined and leaves sections untouched when flag is off or undefined", async () => {
		const m = makeMockPi(false);
		const dir = makeTempFiles({ "a.txt": "hello" });
		m.start({ cwd: dir });
		await m.callTool("pin_context", { path: "a.txt" });
		for (const flag of [false, undefined]) {
			m.setFlag(flag);
			const { event, sections } = m.makeBeforeEvent();
			const handler = m.handlers.get("before_agent_start")![0];
			expect(await handler(event, m.makeCtx())).toBeUndefined();
			expect(sections).toEqual({});
		}
	});

	it("returns undefined when flag is true but there are no pins", async () => {
		const m = makeMockPi(true);
		m.start({ cwd: makeTempFiles({}) });
		const { event, sections } = m.makeBeforeEvent();
		await m.runHook("before_agent_start", event, m.makeCtx());
		expect(sections).toEqual({});
	});

	it("injects <pinned_files> section content via sections with file contents and notes", async () => {
		const m = makeMockPi(true);
		const dir = makeTempFiles({ "note.txt": "PINNED_BODY_MARKER" });
		m.start({ cwd: dir });
		await m.runCommand("pin", "note.txt read this first", m.makeCtx());
		const { event, sections } = m.makeBeforeEvent();
		await m.runHook("before_agent_start", event, m.makeCtx());
		expect(sections.pinned_files).toContain("note.txt");
		expect(sections.pinned_files).toContain("read this first");
		expect(sections.pinned_files).toContain("PINNED_BODY_MARKER");
	});

	it("renders missing files as [file unavailable: <path>] instead of throwing", async () => {
		const m = makeMockPi(true);
		m.start({ cwd: makeTempFiles({ "ok.txt": "present-content" }) });
		await m.callTool("pin_context", { path: "ok.txt" });
		await m.callTool("pin_context", { path: "missing.txt" });
		const { event, sections } = m.makeBeforeEvent();
		await m.runHook("before_agent_start", event, m.makeCtx());
		expect(sections.pinned_files).toContain("present-content");
		expect(sections.pinned_files).toContain("[file unavailable: missing.txt]");
	});

	it("truncates large files at 8,000 chars and total pins budget at 24,000 chars", async () => {
		const m = makeMockPi(true);
		const big = "x".repeat(10_000);
		const dir = makeTempFiles({ "1.txt": big, "2.txt": big, "3.txt": big, "4.txt": big, "5.txt": big });
		m.start({ cwd: dir });
		for (const name of ["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]) await m.callTool("pin_context", { path: name });
		const { event, sections } = m.makeBeforeEvent();
		await m.runHook("before_agent_start", event, m.makeCtx());
		const xCount = (sections.pinned_files.match(/x/g) ?? []).length;
		expect(MAX_FILE_CHARS).toBe(8_000);
		expect(MAX_TOTAL_CHARS).toBe(24_000);
		expect(xCount).toBeLessThanOrEqual(24_000);
		expect(xCount).toBeGreaterThanOrEqual(23_900);
		expect(sections.pinned_files).not.toContain("5.txt");
	});

	it("supports absolute paths outside cwd", async () => {
		const m = makeMockPi(true);
		const dir = makeTempFiles({ "abs.txt": "absolute-body" });
		m.start({ cwd: path.join(dir, "nonexistent-subdir") });
		await m.callTool("pin_context", { path: path.join(dir, "abs.txt") });
		const { event, sections } = m.makeBeforeEvent();
		await m.runHook("before_agent_start", event, m.makeCtx());
		expect(sections.pinned_files).toContain("absolute-body");
	});
});
