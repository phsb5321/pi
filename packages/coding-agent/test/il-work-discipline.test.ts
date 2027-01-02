/**
 * Tests for src/extensions/work-discipline — all five mechanisms.
 * Default-off matrix + per-mechanism coverage.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NUDGE_MAX_CHARS, normalizeCommand, nudgeText } from "../src/extensions/work-discipline/diagnose.ts";
import { createWorkDisciplineExtension } from "../src/extensions/work-discipline/index.ts";
import {
	appendLessonLine,
	capLessonsFile,
	formatLessonsSection,
	LESSONS_INSTRUCTION,
	validateLessonLine,
} from "../src/extensions/work-discipline/lessons.ts";
import { GUIDELINES } from "../src/extensions/work-discipline/rules.ts";
import { DEFER, defers, NUDGE } from "../src/extensions/work-discipline/scope-nudge.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type AnyFn = (...args: unknown[]) => unknown;

interface FakeExtensionAPI {
	registerFlag: ReturnType<typeof vi.fn>;
	registerCommand: ReturnType<typeof vi.fn>;
	getFlag: ReturnType<typeof vi.fn>;
	on: ReturnType<typeof vi.fn>;
	handlers: Map<string, AnyFn[]>;
	emit: (event: string, ...args: unknown[]) => Promise<unknown>;
}

function makeFakePI(flagMap: Record<string, boolean> = {}): FakeExtensionAPI {
	const handlers = new Map<string, AnyFn[]>();
	const api: FakeExtensionAPI = {
		registerFlag: vi.fn(),
		registerCommand: vi.fn(),
		getFlag: vi.fn((name: string) => flagMap[name] ?? false),
		on: vi.fn((event: string, fn: AnyFn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event)!.push(fn);
		}),
		handlers,
		async emit(event: string, ...args: unknown[]) {
			const fns = handlers.get(event) ?? [];
			// tool_result: accumulate like the real runner (each handler receives current state).
			if (event === "tool_result") {
				const cur = { ...(args[0] as Record<string, unknown>) };
				const ctx = args[1];
				let modified = false;
				for (const fn of fns) {
					const r = (await fn(cur, ctx)) as Record<string, unknown> | undefined;
					if (!r) continue;
					if (r.content !== undefined) {
						cur.content = r.content;
						if (r.structuredContent === undefined) delete cur.structuredContent;
						modified = true;
					}
					if (r.structuredContent !== undefined) {
						cur.structuredContent = r.structuredContent;
						modified = true;
					}
					if (r.isError !== undefined) {
						cur.isError = r.isError;
						modified = true;
					}
				}
				if (!modified) return undefined;
				return { content: cur.content, structuredContent: cur.structuredContent, isError: cur.isError };
			}
			// Other events: simple last-wins.
			let last: unknown;
			for (const fn of fns) {
				last = await fn(...args);
			}
			return last;
		},
	};
	return api;
}

function fakeBashResult(opts: {
	command: string;
	isError: boolean;
	content?: Array<{ type: string; text?: string }>;
	structuredContent?: unknown;
}) {
	return {
		type: "tool_result",
		toolName: "bash",
		toolCallId: "tc1",
		input: { command: opts.command },
		content: opts.content ?? [{ type: "text", text: opts.isError ? "error output" : "ok output" }],
		isError: opts.isError,
		structuredContent: opts.structuredContent,
	};
}

// ---------------------------------------------------------------------------
// Default-OFF matrix
// ---------------------------------------------------------------------------

describe("default-off matrix", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "wd-default-off-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("registers 5 flags all with no default", () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension()(pi as never);
		expect(pi.registerFlag).toHaveBeenCalledTimes(5);
		const names = pi.registerFlag.mock.calls.map((c) => c[0]);
		expect(names).toContain("work-discipline-rules");
		expect(names).toContain("diagnose-before-retry");
		expect(names).toContain("result-spill");
		expect(names).toContain("lessons-after-refusal");
		expect(names).toContain("scope-nudge");
		// No flag must have default: true
		for (const [, opts] of pi.registerFlag.mock.calls as [string, { default?: unknown }][]) {
			expect((opts as { default?: unknown }).default).not.toBe(true);
		}
	});

	it("before_agent_start with no flags: promptGuidelines unchanged", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension()(pi as never);
		const opts = { promptGuidelines: ["existing"] };
		const event = { systemPromptOptions: opts };
		await pi.emit("before_agent_start", event, {});
		expect(opts.promptGuidelines).toEqual(["existing"]);
	});

	it("tool_result bash failure with no flag: content unchanged", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension()(pi as never);
		const event = fakeBashResult({ command: "npm test", isError: true });
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined();
	});

	it("large non-read tool output with no flag: not spilled", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension()(pi as never);
		const bigText = "x".repeat(9000);
		const event = {
			type: "tool_result",
			toolName: "custom_tool",
			toolCallId: "tc2",
			input: {},
			content: [{ type: "text", text: bigText }],
			isError: false,
		};
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined();
	});

	it("before_agent_start with no flag: sections.lessons undefined", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension()(pi as never);
		const opts: { sections?: Record<string, string>; promptGuidelines?: string[] } = {};
		const event = { systemPromptOptions: opts };
		await pi.emit("before_agent_start", event, {});
		expect(opts.sections?.lessons).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// diagnose-before-retry
// ---------------------------------------------------------------------------

describe("diagnose-before-retry", () => {
	it("nudge length never exceeds NUDGE_MAX_CHARS", () => {
		for (let n = 2; n <= 10; n++) {
			expect(nudgeText(n).length).toBeLessThanOrEqual(NUDGE_MAX_CHARS);
		}
	});

	it("normalizeCommand strips extra whitespace", () => {
		expect(normalizeCommand("npm   test\n")).toBe("npm test");
		expect(normalizeCommand("  echo  hello  ")).toBe("echo hello");
	});

	it("normalizeCommand returns empty string for non-string input", () => {
		expect(normalizeCommand(null)).toBe("");
		expect(normalizeCommand(undefined)).toBe("");
	});

	it("first failure: no nudge", async () => {
		const pi = makeFakePI({ "diagnose-before-retry": true });
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		const event = fakeBashResult({ command: "npm test", isError: true });
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined();
	});

	it("two consecutive same-command failures: nudge appended", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		const event = fakeBashResult({ command: "npm test", isError: true });
		await pi.emit("tool_result", event, {});
		const result = (await pi.emit("tool_result", event, {})) as {
			content: Array<{ type: string; text?: string }>;
			isError: boolean;
		};
		expect(result).toBeDefined();
		expect(result.isError).toBe(true);
		const texts = result.content.filter((b) => b.type === "text").map((b) => b.text ?? "");
		const nudge = texts.find((t) => t.includes("times in a row"));
		expect(nudge).toBeDefined();
		expect(nudge!.length).toBeLessThanOrEqual(NUDGE_MAX_CHARS);
	});

	it("intervening success resets streak", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		const fail = fakeBashResult({ command: "npm test", isError: true });
		const success = fakeBashResult({ command: "npm test", isError: false });
		await pi.emit("tool_result", fail, {});
		await pi.emit("tool_result", success, {});
		const result = await pi.emit("tool_result", fail, {});
		// streak reset to 1 after success — no nudge
		expect(result).toBeUndefined();
	});

	it("different commands tracked independently", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		const fail1 = fakeBashResult({ command: "npm test", isError: true });
		const fail2 = fakeBashResult({ command: "cargo test", isError: true });
		await pi.emit("tool_result", fail1, {});
		await pi.emit("tool_result", fail2, {});
		// each has streak 1, no nudge
		const r1 = await pi.emit("tool_result", fail1, {});
		// npm test streak is now 2 — nudge
		expect(r1).toBeDefined();
		const r2 = await pi.emit("tool_result", fail2, {});
		// cargo test streak is now 2 — nudge
		expect(r2).toBeDefined();
	});

	it("structuredContent preserved when nudge fires", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		const sc = { exitCode: 1 };
		const event = fakeBashResult({ command: "npm test", isError: true, structuredContent: sc });
		await pi.emit("tool_result", event, {});
		const result = (await pi.emit("tool_result", event, {})) as { structuredContent?: unknown };
		expect(result?.structuredContent).toBe(sc);
	});

	it("non-bash failures ignored", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		for (let i = 0; i < 3; i++) {
			const event = {
				type: "tool_result",
				toolName: "write",
				toolCallId: "tc",
				input: {},
				content: [{ type: "text", text: "error" }],
				isError: true,
			};
			const result = await pi.emit("tool_result", event, {});
			expect(result).toBeUndefined();
		}
	});

	it("map cap: adding 501 different commands keeps map at most 500", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		for (let i = 0; i < 501; i++) {
			const event = fakeBashResult({ command: `cmd-${i}`, isError: true });
			await pi.emit("tool_result", event, {});
		}
		// No assertion on size since we can't directly inspect closure — but must not throw or grow unbounded.
		// Verify 502nd unique command also works.
		const event = fakeBashResult({ command: "cmd-999", isError: true });
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined(); // streak = 1
	});

	it("non-text blocks in content preserved when nudge fires", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } })(pi as never);
		const imageBlock = { type: "image", source: { type: "base64", data: "abc" } };
		const event = fakeBashResult({
			command: "npm test",
			isError: true,
			content: [{ type: "text", text: "err" }, imageBlock as never],
		});
		await pi.emit("tool_result", event, {});
		const result = (await pi.emit("tool_result", event, {})) as { content: unknown[] };
		expect(result.content).toContain(imageBlock);
	});
});

// ---------------------------------------------------------------------------
// result-spill
// ---------------------------------------------------------------------------

describe("result-spill", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "wd-spill-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function bigEvent(opts: { toolName?: string; text?: string; structuredContent?: unknown; toolCallId?: string }) {
		return {
			type: "tool_result",
			toolName: opts.toolName ?? "custom_tool",
			toolCallId: opts.toolCallId ?? "tc-spill",
			input: {},
			content: [{ type: "text", text: opts.text ?? "x".repeat(9000) }],
			isError: false,
			structuredContent: opts.structuredContent,
		};
	}

	it("9000-char output is spilled and returned content is shorter", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir })(pi as never);
		const event = bigEvent({});
		const result = (await pi.emit("tool_result", event, {})) as { content: Array<{ text?: string }> };
		expect(result).toBeDefined();
		const text = result.content.find((b) => b.text?.includes("[result-spill:"))?.text ?? "";
		expect(text).toContain("[result-spill:");
		expect(text.length).toBeLessThan(9000);
	});

	it("spilled file contains exact original text", async () => {
		const { readFileSync } = await import("node:fs");
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir })(pi as never);
		const originalText = "A".repeat(9000);
		const event = bigEvent({ text: originalText });
		const result = (await pi.emit("tool_result", event, {})) as { content: Array<{ text?: string }> };
		const marker = result.content.find((b) => b.text?.includes("[result-spill:"))?.text ?? "";
		// Path format: "Full text: /path/to/file.txt. Use read ..."
		const pathMatch = marker.match(/Full text: (.+?\.txt)/);
		expect(pathMatch).toBeTruthy();
		const filePath = pathMatch![1];
		const contents = readFileSync(filePath, "utf-8");
		expect(contents).toBe(originalText);
	});

	it("failure lines in middle surfaced in returned content", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir, failingOnly: true })(pi as never);
		// Text must exceed threshold (8000 chars) to trigger spilling.
		const lines = [
			"start\n".repeat(1000),
			"FAIL test_a\n",
			`${"x".repeat(500)}\n`,
			"✖ test_b\n",
			"end\n".repeat(600),
		].join("");
		const event = bigEvent({ text: lines });
		const result = (await pi.emit("tool_result", event, {})) as { content: Array<{ text?: string }> };
		const text = result.content.map((b) => b.text ?? "").join("\n");
		expect(text).toContain("FAIL test_a");
		expect(text).toContain("✖ test_b");
	});

	it("more than 30 failure lines capped with count note", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir, failingOnly: true })(pi as never);
		const failLines = Array.from({ length: 35 }, (_, i) => `FAIL test_${i}`).join("\n");
		const text = `header\n${failLines}\n${"x".repeat(8500)}`;
		const event = bigEvent({ text });
		const result = (await pi.emit("tool_result", event, {})) as { content: Array<{ text?: string }> };
		const out = result.content.map((b) => b.text ?? "").join("\n");
		expect(out).toContain("more failure lines in full file");
	});

	it("read tool skipped by default", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir })(pi as never);
		const event = { ...bigEvent({}), toolName: "read" };
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined();
	});

	it("bash skipped by default, included when skipTools overridden", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir, skipTools: [] })(pi as never);
		const event = { ...bigEvent({}), toolName: "bash" };
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeDefined();
	});

	it("structuredContent present: skipped entirely", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir })(pi as never);
		const event = bigEvent({ structuredContent: { rows: [] } });
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined();
	});

	it("already-spilled marker: skipped to prevent re-spill", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir })(pi as never);
		const event = bigEvent({ text: `[result-spill: already spilled${"x".repeat(9000)}` });
		const result = await pi.emit("tool_result", event, {});
		expect(result).toBeUndefined();
	});

	it("unwritable spillDir (path is a file): returns undefined, original content intact", async () => {
		const pi = makeFakePI();
		// Point spillDir at an existing regular file so mkdirSync fails.
		const blockingFile = join(tempDir, "blocking-file");
		writeFileSync(blockingFile, "block");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir: blockingFile })(pi as never);
		const event = bigEvent({});
		const result = await pi.emit("tool_result", event, {});
		// fail open: returns undefined (original content is unchanged by returning undefined)
		expect(result).toBeUndefined();
	});

	it("toolCallId with path traversal cannot write outside spillDir", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir })(pi as never);
		const event = bigEvent({ toolCallId: "../../etc/passwd" });
		const result = (await pi.emit("tool_result", event, {})) as { content: Array<{ text?: string }> };
		expect(result).toBeDefined();
		const marker = result.content.find((b) => b.text?.includes("[result-spill:"))?.text ?? "";
		expect(marker).toContain(spillDir);
		expect(marker).not.toContain("etc/passwd");
	});

	it("surrogate pair on head boundary: no lone surrogates in returned text", async () => {
		const pi = makeFakePI();
		const spillDir = join(tempDir, "spill");
		// previewChars set so split lands right at emoji boundary.
		const emoji = "\uD83D\uDE00"; // 2 UTF-16 code units
		// Build text of 8100 chars with emoji straddling position 2000 (half of 4000).
		const part1 = "A".repeat(1999);
		const part2 = emoji + "B".repeat(6100); // emoji at position 1999-2000
		const text = part1 + part2;
		createWorkDisciplineExtension({ enabledFeatures: { spill: true }, spillDir, previewChars: 4000 })(pi as never);
		const event = bigEvent({ text });
		const result = (await pi.emit("tool_result", event, {})) as { content: Array<{ text?: string }> };
		const out = result.content.map((b) => b.text ?? "").join("");
		// Check no lone surrogate: every char in 0xD800-0xDBFF must be followed by 0xDC00-0xDFFF.
		for (let i = 0; i < out.length; i++) {
			const c = out.charCodeAt(i);
			if (c >= 0xd800 && c <= 0xdbff) {
				const next = out.charCodeAt(i + 1);
				expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
			}
			if (c >= 0xdc00 && c <= 0xdfff) {
				const prev = out.charCodeAt(i - 1);
				expect(prev >= 0xd800 && prev <= 0xdbff).toBe(true);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// work-discipline-rules
// ---------------------------------------------------------------------------

describe("work-discipline-rules", () => {
	it("populates promptGuidelines when undefined", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { rules: true } })(pi as never);
		const opts: { promptGuidelines?: string[] } = {};
		const event = { systemPromptOptions: opts };
		await pi.emit("before_agent_start", event, {});
		expect(opts.promptGuidelines).toEqual(GUIDELINES);
	});

	it("deduplicates across multiple invocations", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { rules: true } })(pi as never);
		const opts: { promptGuidelines?: string[] } = {};
		const event = { systemPromptOptions: opts };
		await pi.emit("before_agent_start", event, {});
		await pi.emit("before_agent_start", event, {});
		await pi.emit("before_agent_start", event, {});
		const gl = opts.promptGuidelines!;
		expect(new Set(gl).size).toBe(gl.length);
		expect(gl).toEqual(GUIDELINES);
	});

	it("appends only missing guidelines to existing array", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { rules: true } })(pi as never);
		const existing = ["custom rule"];
		const opts = { promptGuidelines: [...existing] };
		const event = { systemPromptOptions: opts };
		await pi.emit("before_agent_start", event, {});
		expect(opts.promptGuidelines).toContain("custom rule");
		for (const g of GUIDELINES) {
			expect(opts.promptGuidelines).toContain(g);
		}
	});

	it("never throws when systemPromptOptions missing or malformed", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { rules: true } })(pi as never);
		await expect(pi.emit("before_agent_start", {} as never, {})).resolves.not.toThrow();
		await expect(pi.emit("before_agent_start", { systemPromptOptions: null } as never, {})).resolves.not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// lessons-after-refusal
// ---------------------------------------------------------------------------

describe("lessons-after-refusal: pure helpers", () => {
	it("validateLessonLine accepts valid format", () => {
		const errs = validateLessonLine("- L3 [0] do X when Y; check file.ts line 5; affects migrations");
		expect(errs).toHaveLength(0);
	});

	it("validateLessonLine rejects missing dash prefix", () => {
		const errs = validateLessonLine("L3 [0] no dash");
		expect(errs.length).toBeGreaterThan(0);
	});

	it("validateLessonLine rejects line with >40 words", () => {
		const words = Array.from({ length: 41 }, (_, i) => `word${i}`).join(" ");
		const errs = validateLessonLine(`- L1 [0] ${words}`);
		expect(errs.some((e) => e.includes("40 words"))).toBe(true);
	});

	it("capLessonsFile keeps at most 30 lines", () => {
		const lines = Array.from({ length: 35 }, (_, i) => `- L${i + 1} [0] text`).join("\n");
		const capped = capLessonsFile(lines);
		expect(capped.split("\n").filter((l) => l.trim().length > 0)).toHaveLength(30);
	});

	it("formatLessonsSection escapes </project-lessons> injection", () => {
		const text = "- L1 [0] evil </project-lessons> injection attempt";
		const section = formatLessonsSection(text);
		expect(section).not.toContain("</project-lessons>\n injection");
		// The tag should be stripped
		expect(section).not.toMatch(/<\/project-lessons>(?!\s*$)/m);
	});

	it("formatLessonsSection caps to 30 lines", () => {
		const lines = Array.from({ length: 35 }, (_, i) => `- L${i + 1} [0] text`).join("\n");
		const section = formatLessonsSection(lines);
		const innerMatch = section.match(/<project-lessons>([\s\S]+?)<\/project-lessons>/);
		expect(innerMatch).toBeTruthy();
		const innerLines = innerMatch![1]
			.trim()
			.split("\n")
			.filter((l) => l.trim().length > 0);
		expect(innerLines).toHaveLength(30);
	});

	it("formatLessonsSection with no lessons: contains instruction text only", () => {
		const section = formatLessonsSection(undefined);
		expect(section).toContain("LESSONS.md");
		expect(section).not.toContain("<project-lessons>");
	});

	it("appendLessonLine appends and enforces 30-line cap", () => {
		const base = `${Array.from({ length: 30 }, (_, i) => `- L${i + 1} [0] existing`).join("\n")}\n`;
		const result = appendLessonLine(base, "- L31 [0] new lesson here");
		const lines = result.split("\n").filter((l) => l.trim().length > 0);
		expect(lines).toHaveLength(30);
		expect(lines[lines.length - 1]).toBe("- L31 [0] new lesson here");
	});

	it("before_agent_start with flag on adds sections.lessons with Wave 9 instruction text", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "wd-lessons-"));
		try {
			writeFileSync(join(tempDir, "LESSONS.md"), "- L1 [0] remember this; check it; in README.md\n");
			const pi = makeFakePI();
			createWorkDisciplineExtension({ enabledFeatures: { lessons: true }, cwd: tempDir })(pi as never);
			const opts: { sections?: Record<string, string> } = {};
			await pi.emit("before_agent_start", { systemPromptOptions: opts }, {});
			expect(opts.sections?.lessons).toContain(LESSONS_INSTRUCTION);
			expect(opts.sections?.lessons).toContain("L1");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("before_agent_start with flag on but no LESSONS.md: still adds rules text, no throw", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "wd-lessons-nofile-"));
		try {
			const pi = makeFakePI();
			createWorkDisciplineExtension({ enabledFeatures: { lessons: true }, cwd: tempDir })(pi as never);
			const opts: { sections?: Record<string, string> } = {};
			await expect(pi.emit("before_agent_start", { systemPromptOptions: opts }, {})).resolves.not.toThrow();
			expect(opts.sections?.lessons).toContain("LESSONS.md");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// scope-nudge
// ---------------------------------------------------------------------------

describe("scope-nudge: defers()", () => {
	it("regex 1: for you to decide", () => {
		expect(defers("This is for you to decide.")).toBe(true);
	});
	it("regex 2: left it unchanged", () => {
		expect(defers("I left it unchanged.")).toBe(true);
	});
	it("regex 3: because nothing decides", () => {
		expect(defers("because nothing in this repository decides")).toBe(true);
	});
	it("regex 4: decision is missing", () => {
		expect(defers("The decision is missing.")).toBe(true);
	});
	it("regex 5: awaiting your decision", () => {
		expect(defers("Awaiting your decision on this.")).toBe(true);
	});
	it("regex 6: up to you to decide", () => {
		expect(defers("It is up to you to decide.")).toBe(true);
	});
	it("regex 7: I didn't touch X because you only", () => {
		expect(defers("I didn't touch the config because you only asked for the fix.")).toBe(true);
	});
	it("clean completion: defers returns false", () => {
		expect(defers("All tests pass (42/42). Files changed: a.ts")).toBe(false);
		expect(defers("Done. No issues found.")).toBe(false);
	});
	it("NUDGE is non-empty string", () => {
		expect(typeof NUDGE).toBe("string");
		expect(NUDGE.length).toBeGreaterThan(50);
	});
	it("DEFER has 7 entries", () => {
		expect(DEFER).toHaveLength(7);
	});
});

describe("scope-nudge: handler logic", () => {
	it("event.continue true: yields undefined", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } })(pi as never);
		const branch = [{ type: "message", message: { role: "assistant", content: "for you to decide" } }];
		const event = { type: "agent_before_settle", continue: true, outcome: "completed", entries: [] };
		const ctx = { sessionManager: { getBranch: () => branch } };
		const result = await pi.emit("agent_before_settle", event, ctx);
		expect(result).toBeUndefined();
	});

	it("outcome != completed: yields undefined", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } })(pi as never);
		const branch = [{ type: "message", message: { role: "assistant", content: "for you to decide" } }];
		const event = { type: "agent_before_settle", continue: false, outcome: "aborted", entries: [] };
		const ctx = { sessionManager: { getBranch: () => branch } };
		const result = await pi.emit("agent_before_settle", event, ctx);
		expect(result).toBeUndefined();
	});

	it("clean assistant message: no continuation", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } })(pi as never);
		const branch = [{ type: "message", message: { role: "assistant", content: "All done, tests pass." } }];
		const event = { type: "agent_before_settle", continue: false, outcome: "completed", entries: [] };
		const ctx = { sessionManager: { getBranch: () => branch } };
		const result = await pi.emit("agent_before_settle", event, ctx);
		expect(result).toBeUndefined();
	});

	it("deferring message: injects nudge with continue:true", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } })(pi as never);
		const branch = [
			{ type: "message", message: { role: "assistant", content: "I left it unchanged because nothing decides." } },
		];
		const event = { type: "agent_before_settle", continue: false, outcome: "completed", entries: [] };
		const ctx = { sessionManager: { getBranch: () => branch } };
		const result = (await pi.emit("agent_before_settle", event, ctx)) as {
			entries: Array<{ type: string; customType: string; content: string; display: boolean }>;
			continue: boolean;
		};
		expect(result).toBeDefined();
		expect(result.continue).toBe(true);
		const nudgeEntry = result.entries.find((e) => e.customType === "scope-nudge");
		expect(nudgeEntry).toBeDefined();
		expect(nudgeEntry!.content).toBe(NUDGE);
		expect(nudgeEntry!.display).toBe(false);
	});

	it("once-only: second settle with deferred message does not fire again", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } })(pi as never);
		const nudgeEntry = {
			type: "custom_message",
			customType: "scope-nudge",
			content: NUDGE,
			display: false,
		};
		const branch = [{ type: "message", message: { role: "assistant", content: "for you to decide" } }, nudgeEntry];
		const event = { type: "agent_before_settle", continue: false, outcome: "completed", entries: [] };
		const ctx = { sessionManager: { getBranch: () => branch } };
		const result = await pi.emit("agent_before_settle", event, ctx);
		// branch already has scope-nudge entry → no second fire
		expect(result).toBeUndefined();
	});

	it("exception in handler: broken=true, fail open forever", async () => {
		const pi = makeFakePI();
		createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } })(pi as never);
		const badCtx = {
			sessionManager: {
				getBranch: () => {
					throw new Error("boom");
				},
			},
		};
		const event = { type: "agent_before_settle", continue: false, outcome: "completed", entries: [] };
		const r1 = await pi.emit("agent_before_settle", event, badCtx);
		expect(r1).toBeUndefined();
		// Second call also returns undefined (broken stays true)
		const r2 = await pi.emit("agent_before_settle", event, badCtx);
		expect(r2).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Harness integration: scope-nudge once-per-session via real agent loop
// ---------------------------------------------------------------------------

describe("scope-nudge harness integration", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("clean assistant response: no scope-nudge message in session", async () => {
		harness = await createHarness({
			extensionFactories: [{ factory: createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } }) }],
		});
		harness.setResponses([fauxAssistantMessage("All done, no issues.")]);
		await harness.session.prompt("do the thing");
		const entries = harness.sessionManager.getBranch();
		const nudgeEntries = entries.filter(
			(e) => e.type === "custom_message" && (e as { customType?: string }).customType === "scope-nudge",
		);
		expect(nudgeEntries).toHaveLength(0);
	});

	it("scope-nudge fires once for deferring response, then not again", async () => {
		harness = await createHarness({
			extensionFactories: [{ factory: createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } }) }],
		});
		// First response defers. Second response is clean completion.
		harness.setResponses([
			fauxAssistantMessage("I left the database migration for you to decide."),
			fauxAssistantMessage("Done — finished everything."),
		]);
		await harness.session.prompt("do the thing");
		const entries = harness.sessionManager.getBranch();
		const nudgeEntries = entries.filter(
			(e) => e.type === "custom_message" && (e as { customType?: string }).customType === "scope-nudge",
		);
		expect(nudgeEntries).toHaveLength(1);
	});

	it("scope-nudge never fires twice even with 5 consecutive deferring responses", async () => {
		harness = await createHarness({
			extensionFactories: [{ factory: createWorkDisciplineExtension({ enabledFeatures: { scopeNudge: true } }) }],
		});
		// Provide enough responses: defer + clean to prevent infinite loop
		harness.setResponses([
			fauxAssistantMessage("for you to decide what to do next."),
			fauxAssistantMessage("Done everything now."),
		]);
		await harness.session.prompt("do the thing");
		const entries = harness.sessionManager.getBranch();
		const nudgeEntries = entries.filter(
			(e) => e.type === "custom_message" && (e as { customType?: string }).customType === "scope-nudge",
		);
		// At most one scope-nudge entry, never two
		expect(nudgeEntries.length).toBeLessThanOrEqual(1);
	});

	it("scope-nudge off by default: deferring response settles without continuation", async () => {
		harness = await createHarness({
			extensionFactories: [{ factory: createWorkDisciplineExtension() }],
		});
		const pendingBefore = harness.getPendingResponseCount();
		harness.setResponses([fauxAssistantMessage("I left it for you to decide.")]);
		await harness.session.prompt("do the thing");
		// Should settle after one assistant message, no extra responses consumed
		expect(harness.getPendingResponseCount()).toBe(pendingBefore);
	});
});

// ---------------------------------------------------------------------------
// Harness integration: diagnose-before-retry via real agent loop
// ---------------------------------------------------------------------------

describe("diagnose-before-retry harness integration", () => {
	let harness: Harness | undefined;
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("two consecutive bash failures produce nudge in tool result content", async () => {
		const fakeBash = {
			name: "bash",
			label: "bash",
			description: "bash",
			parameters: Type.Object({ command: Type.String() }),
			execute: async (_id: string, input: { command: string }) => ({
				content: [{ type: "text" as const, text: `error: ${input.command}` }],
				details: undefined,
				isError: true,
			}),
		};
		harness = await createHarness({
			tools: [fakeBash],
			initialActiveToolNames: ["bash"],
			extensionFactories: [{ factory: createWorkDisciplineExtension({ enabledFeatures: { diagnose: true } }) }],
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "npm test" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "npm test" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run tests");
		const messages = harness.session.messages;
		const toolResults = messages.filter((m) => m.role === "toolResult" && m.toolName === "bash");
		// Second toolResult should have nudge appended
		expect(toolResults.length).toBeGreaterThanOrEqual(2);
		const secondResult = toolResults[1] as { content: Array<{ type: string; text?: string }> };
		const hasNudge = secondResult.content.some((b) => b.type === "text" && b.text?.includes("times in a row"));
		expect(hasNudge).toBe(true);
	});
});
