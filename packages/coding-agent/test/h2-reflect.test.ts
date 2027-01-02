/** Tests for the harness-reflect built-in extension (Harness² cross-session Experience Reflection). */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "../../agent/src/index.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../src/core/extensions/types.ts";
import {
	analyzeTranscriptEvents,
	applyProposal,
	createHarnessReflectExtension,
	deterministicProposals,
	diffInputs,
	eventsFromSessionBranch,
	listLedgerEntries,
	parseReflectionResponse,
	runDiagnostics,
	validateProposal,
} from "../src/extensions/harness-reflect/index.ts";
import {
	appendLedgerEntry,
	MAX_LEDGER_ENTRIES,
	readLedger,
	rollbackLast,
} from "../src/extensions/harness-reflect/ledger.ts";
import { addLesson, listLessons, renderRelevantLessons } from "../src/extensions/harness-reflect/lessons.ts";
import {
	buildReflectionPrompt,
	MAX_PROMPT_CHARS,
	MAX_PROMPT_EVENTS,
} from "../src/extensions/harness-reflect/reflector.ts";
import {
	C8_REJECTION_REASON,
	MANAGED_END,
	MANAGED_START,
	revertEntry,
} from "../src/extensions/harness-reflect/surface.ts";
import { deriveFriction, sanitizeErrorSnippet } from "../src/extensions/harness-reflect/transcript.ts";
import type {
	DiagnosticLesson,
	FrictionPoint,
	HarnessProposal,
	LedgerEntry,
	TimelineItem,
} from "../src/extensions/harness-reflect/types.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const tempDirs: string[] = [];
const harnesses: Harness[] = [];

afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "h2-reflect-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeProject(): string {
	return makeTempDir("h2-reflect-proj-");
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

function assistantCall(id: string, toolName: string, args: Record<string, unknown>, ts = Date.now()) {
	return {
		type: "message",
		id: `e-${id}`,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "assistant" as const,
			content: [{ type: "toolCall", id, name: toolName, arguments: args }],
			timestamp: ts,
		},
	};
}

function toolResult(
	id: string,
	toolName: string,
	text: string,
	isError: boolean,
	ts = Date.now(),
	extra?: Record<string, unknown>,
) {
	return {
		type: "message",
		id: `e-tr-${id}`,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName,
			content: [{ type: "text", text }],
			isError,
			timestamp: ts,
			...extra,
		},
	};
}

function userMsg(text: string, ts = Date.now()) {
	return {
		type: "message",
		id: `e-u-${ts}-${text.slice(0, 4)}`,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
	};
}

function skillProposal(overrides: Partial<HarnessProposal> = {}): HarnessProposal {
	return {
		id: "prop-skill-1",
		component: "c6_skill",
		targetRel: ".pi/skills/foo-bar/SKILL.md",
		summary: "Foo bar recovery procedure",
		triggerLine: "- When foo bar tasks arise, load the `foo-bar` skill.",
		contentDelta: "# Foo Bar Procedure\n\n1. Run the smallest check.\n",
		confidence: 0.9,
		...overrides,
	};
}

describe("transcript parsing and friction detection", () => {
	it("pairs assistant toolCall blocks with toolResult by toolCallId and tracks toolStats", () => {
		const branch = [
			userMsg("run tests", 1000),
			assistantCall("tc1", "bash", { command: "npm test" }, 1010),
			toolResult("tc1", "bash", "FAIL src/a.test.ts\nstack trace", true, 1020, { durationMs: 42 }),
			assistantCall("tc2", "bash", { command: "npm test" }, 1030),
			toolResult("tc2", "bash", "FAIL src/a.test.ts again", true, 1040),
			assistantCall("tc3", "read", { path: "src/a.ts" }, 1050),
			toolResult("tc3", "read", "export const a = 1;", false, 1060),
		];
		const events = eventsFromSessionBranch(branch);
		const { friction, toolStats } = analyzeTranscriptEvents(events);
		expect(toolStats).toEqual({ calls: 3, errors: 2 });
		expect(friction.some((f) => f.type === "tool_error_loop" && f.toolName === "bash" && f.frequency === 2)).toBe(
			true,
		);
		expect(friction.some((f) => f.type === "repetitive_retries" && f.toolName === "bash")).toBe(true);
	});

	it("pairs out-of-order toolResult ids to their originating toolCall input", () => {
		const events: TimelineItem[] = [
			{ type: "tool_call", toolCallId: "a", toolName: "bash", input: { command: "npm test" } },
			{ type: "tool_call", toolCallId: "b", toolName: "bash", input: { command: "npm run build" } },
			{ type: "tool_result", toolCallId: "b", toolName: "bash", content: "build failed", isError: true },
			{ type: "tool_result", toolCallId: "a", toolName: "bash", content: "test failed", isError: true },
		];
		const { friction } = analyzeTranscriptEvents(events);
		const loop = friction.find((f) => f.type === "tool_error_loop");
		expect(loop?.toolName).toBe("bash");
	});

	it("does NOT flag tool_error_loop after a single failure", () => {
		const events = eventsFromSessionBranch([
			assistantCall("t1", "bash", { command: "npm test" }),
			toolResult("t1", "bash", "FAIL once", true),
		]);
		expect(deriveFriction(events).some((f) => f.type === "tool_error_loop")).toBe(false);
	});

	it("sanitizes ANSI codes, HTML tags, and backticks in sampleErrors to 180 chars", () => {
		const dirty = `\x1b[31mError:\x1b[0m <b>bad</b> \`npm test\` ${"x".repeat(300)}\nsecond line`;
		const events = eventsFromSessionBranch([
			assistantCall("t1", "bash", { command: "npm test" }),
			toolResult("t1", "bash", dirty, true),
			assistantCall("t2", "bash", { command: "npm test --fix" }),
			toolResult("t2", "bash", dirty, true),
		]);
		const loop = deriveFriction(events).find((f) => f.type === "tool_error_loop")!;
		expect(loop.sampleErrors[0]).not.toContain("\x1b");
		expect(loop.sampleErrors[0]).not.toContain("`");
		expect(loop.sampleErrors[0]).not.toContain("<");
		expect(loop.sampleErrors[0]).toContain("Error:");
		expect(loop.sampleErrors[0]!.length).toBeLessThanOrEqual(180);
		expect(sanitizeErrorSnippet("first\nsecond")).toBe("first");
	});

	it("requires an actual consecutive streak for repetitive_retries (non-consecutive identical failures do not trigger streak)", () => {
		const nonStreak = eventsFromSessionBranch([
			assistantCall("t1", "bash", { command: "npm   test" }),
			toolResult("t1", "bash", "FAIL 1", true),
			assistantCall("t2", "bash", { command: "npm test -- other" }),
			toolResult("t2", "bash", "FAIL 2", true),
			assistantCall("t3", "bash", { command: "npm test" }),
			toolResult("t3", "bash", "FAIL 3", true),
		]);
		expect(deriveFriction(nonStreak).some((f) => f.type === "repetitive_retries")).toBe(false);

		const streak = eventsFromSessionBranch([
			assistantCall("s1", "bash", { command: "npm   test" }),
			toolResult("s1", "bash", "FAIL 1", true),
			assistantCall("s2", "bash", { command: " npm test " }),
			toolResult("s2", "bash", "FAIL 2", true),
		]);
		const retry = deriveFriction(streak).find((f) => f.type === "repetitive_retries");
		expect(retry?.frequency).toBe(2);
	});

	it("computes diffInputs lines and attaches What changed contrast in deterministic skill proposals", () => {
		const diff = diffInputs({ command: "npm test" }, { command: "npm test -- --run" });
		expect(diff).toBe('- command: "npm test"\n+ command: "npm test -- --run"');

		const events = eventsFromSessionBranch([
			assistantCall("t1", "bash", { command: "npm test" }),
			toolResult("t1", "bash", "ERR_WORKER_TOO_MANY\nmore detail", true),
			assistantCall("t2", "bash", { command: "npm test" }),
			toolResult("t2", "bash", "ERR_WORKER_TOO_MANY again", true),
			assistantCall("t3", "bash", { command: "npm test -- --runInBand" }),
			toolResult("t3", "bash", "PASS all tests", false),
		]);
		const friction = deriveFriction(events);
		const proposals = deterministicProposals(friction, events);
		const skill = proposals.find((p) => p.component === "c6_skill")!;
		expect(skill).toBeDefined();
		expect(skill.contentDelta).toContain("What changed when it worked");
		expect(skill.contentDelta).toContain('- command: "npm test"');
		expect(skill.contentDelta).toContain('+ command: "npm test -- --runInBand"');
	});

	it("dual-signal user_correction: initial spec 'don't use jQuery' is NOT flagged", () => {
		const events = eventsFromSessionBranch([
			userMsg("don't use jQuery for this page, use vanilla JS"),
			assistantCall("t1", "edit", { path: "page.js", content: "const x = 1" }),
			toolResult("t1", "edit", "ok", false),
		]);
		expect(deriveFriction(events).some((f) => f.type === "user_correction")).toBe(false);
	});

	it("dual-signal user_correction: explicit correction after tool errors IS flagged", () => {
		const ts = Date.now();
		const events = eventsFromSessionBranch([
			userMsg("Please update the dependency config", ts),
			assistantCall("t1", "edit", { path: "package.json" }, ts + 10),
			toolResult("t1", "edit", "updated package.json dependencies", false, ts + 20),
			assistantCall("t2", "bash", { command: "npm install" }, ts + 30),
			toolResult("t2", "bash", "ERR! failed to edit package.json lockfile", true, ts + 40),
			assistantCall("t3", "read", { path: "package.json" }, ts + 50),
			toolResult("t3", "read", "{ }", false, ts + 60),
			userMsg("No, that's wrong — don't edit package.json, revert that", ts + 100),
		]);
		const corr = deriveFriction(events).find((f) => f.type === "user_correction");
		expect(corr).toBeDefined();
		expect(corr!.sampleErrors[0]).toContain("package.json");
	});

	it("flags context_spill when two tool outputs exceed 20,000 chars and proposes c4_tool_guidance", () => {
		const big = "x".repeat(21_000);
		const events = eventsFromSessionBranch([
			assistantCall("t1", "bash", { command: "npm test" }),
			toolResult("t1", "bash", big, false),
			assistantCall("t2", "bash", { command: "npm run build" }),
			toolResult("t2", "bash", big, false),
		]);
		const friction = deriveFriction(events);
		const spill = friction.find((f) => f.type === "context_spill");
		expect(spill?.frequency).toBe(2);
		const props = deterministicProposals(friction, events);
		const spillProp = props.find((p) => p.component === "c4_tool_guidance")!;
		expect(spillProp.targetRel).toBe(".pi/rules/tool-guidance.md");
		expect(spillProp.contentDelta).toContain("run.log");
	});

	it("marks deterministic user_correction proposals as review-only (never in auto allowlist)", () => {
		const friction: FrictionPoint[] = [
			{
				type: "user_correction",
				description: "User corrected file choice",
				frequency: 1,
				sampleErrors: ["wrong file, revert that"],
			},
		];
		const props = deterministicProposals(friction);
		expect(props[0]!.component).toBe("c2_rules");
		expect(props[0]!.basedOnUserCorrection).toBe(true);
		expect(props[0]!.confidence).toBeLessThan(0.85);
	});
});

describe("validateProposal security and schema", () => {
	it("rejects path escapes, backslashes, and absolute paths", () => {
		const cwd = makeProject();
		for (const targetRel of [
			"../evil",
			".pi/skills/../../evil/SKILL.md",
			"/tmp/evil/SKILL.md",
			".pi\\skills\\evil\\SKILL.md",
			"./.pi/skills/foo-bar/SKILL.md",
		]) {
			const v = validateProposal(skillProposal({ targetRel }), cwd);
			expect(v.valid).toBe(false);
		}
	});

	it("rejects wrong directory prefix for a component", () => {
		const cwd = makeProject();
		const v = validateProposal(skillProposal({ targetRel: ".pi/agents/foo-bar.md" }), cwd);
		expect(v.valid).toBe(false);
	});

	it("always rejects c8_plugin with the exact policy reason", () => {
		const cwd = makeProject();
		const v = validateProposal(
			skillProposal({ component: "c8_plugin", targetRel: ".pi/extensions/evil.ts", summary: "plugin" }),
			cwd,
		);
		expect(v.valid).toBe(false);
		expect(v.errors.join(" ")).toContain(
			"c8_plugin writes executable code; harness-reflect never auto-applies code surfaces",
		);
		expect(C8_REJECTION_REASON).toBe(
			"c8_plugin writes executable code; harness-reflect never auto-applies code surfaces",
		);
	});

	it("rejects c7_script by default and allows validation only with allowScripts: true", () => {
		const cwd = makeProject();
		const script = skillProposal({
			component: "c7_script",
			targetRel: ".pi/scripts/check.py",
			contentDelta: "print('ok')\n",
		});
		expect(validateProposal(script, cwd).valid).toBe(false);
		expect(validateProposal(script, cwd, { allowScripts: true }).valid).toBe(true);
		const res = applyProposal(script, cwd);
		expect(res.success).toBe(false);
		expect(existsSync(join(cwd, ".pi/scripts/check.py"))).toBe(false);
	});

	it("rejects symlink escape where .pi/skills points to an outside directory", () => {
		const cwd = makeProject();
		const outside = makeTempDir("h2-reflect-outside-");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		symlinkSync(outside, join(cwd, ".pi/skills"));
		const v = validateProposal(skillProposal(), cwd);
		expect(v.valid).toBe(false);
		expect(v.errors.join(" ")).toMatch(/symlink|outside project/i);
		const apply = applyProposal(skillProposal(), cwd);
		expect(apply.success).toBe(false);
		expect(readdirSync(outside)).toEqual([]);
	});

	it("enforces c6_skill triggerLine and frontmatter name rules", () => {
		const cwd = makeProject();
		expect(validateProposal(skillProposal({ triggerLine: "   " }), cwd).valid).toBe(false);
		expect(validateProposal(skillProposal({ triggerLine: "line one\nline two" }), cwd).valid).toBe(false);
		expect(validateProposal(skillProposal({ triggerLine: "x".repeat(201) }), cwd).valid).toBe(false);
		expect(validateProposal(skillProposal({ contentDelta: "---\nname: other-skill\n---\nbody\n" }), cwd).valid).toBe(
			false,
		);
	});

	it("rejects embedded managed-section markers, control characters, and oversize contentDelta uniformly", () => {
		const cwd = makeProject();
		expect(validateProposal(skillProposal({ contentDelta: `hi ${MANAGED_START} bye` }), cwd).valid).toBe(false);
		expect(validateProposal(skillProposal({ contentDelta: "hi\x00bye" }), cwd).valid).toBe(false);
		expect(validateProposal(skillProposal({ contentDelta: "a".repeat(13_000) }), cwd).valid).toBe(false);
	});

	it("enforces c5_subagent frontmatter and read-only tools allowlist", () => {
		const cwd = makeProject();
		const good = skillProposal({
			component: "c5_subagent",
			targetRel: ".pi/agents/researcher.md",
			contentDelta:
				"---\nname: researcher\ndescription: Reads code\ntools: read, grep, find, ls\n---\n# Researcher\n",
		});
		expect(validateProposal(good, cwd).valid).toBe(true);
		const bad = { ...good, contentDelta: good.contentDelta.replace("read, grep, find, ls", "read, bash, write") };
		expect(validateProposal(bad, cwd).valid).toBe(false);
	});
});

describe("applyProposal, ledger persistence, and rollback", () => {
	it("c1_prompt manages only AGENTS.md markers and preserves surrounding user text byte-for-byte after apply and rollback", () => {
		const cwd = makeProject();
		const header = "# My custom header\nDo not touch\n\n";
		writeFileSync(join(cwd, "AGENTS.md"), `${header}<!-- tail note -->\n`);
		const p1 = skillProposal({
			id: "c1-a",
			component: "c1_prompt",
			targetRel: "AGENTS.md",
			contentDelta: "Rule alpha",
		});
		const p2 = skillProposal({
			id: "c1-b",
			component: "c1_prompt",
			targetRel: "AGENTS.md",
			contentDelta: "Rule beta",
		});
		const r1 = applyProposal(p1, cwd);
		expect(r1.success).toBe(true);
		const r2 = applyProposal(p2, cwd);
		expect(r2.success).toBe(true);
		const after = readFileSync(join(cwd, "AGENTS.md"), "utf-8");
		expect(countOccurrences(after, MANAGED_START)).toBe(1);
		expect(countOccurrences(after, MANAGED_END)).toBe(1);
		expect(after.startsWith(header)).toBe(true);
		expect(after).toContain("Rule alpha");
		expect(after).toContain("Rule beta");

		expect(rollbackLast(cwd).success).toBe(true);
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).toContain("Rule alpha");
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).not.toContain("Rule beta");
		expect(rollbackLast(cwd).success).toBe(true);
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).toBe(`${header}<!-- tail note -->\n`);
	});

	it("c1_prompt on an empty project creates AGENTS.md and rollback deletes it when it did not exist before", () => {
		const cwd = makeProject();
		const res = applyProposal(
			skillProposal({ component: "c1_prompt", targetRel: "AGENTS.md", contentDelta: "Be concise." }),
			cwd,
		);
		expect(res.success).toBe(true);
		expect(existsSync(join(cwd, "AGENTS.md"))).toBe(true);
		expect(rollbackLast(cwd).success).toBe(true);
		expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
	});

	it("is idempotent on exact re-apply: unchanged=true and ledger does not grow", () => {
		const cwd = makeProject();
		const p = skillProposal({ component: "c1_prompt", targetRel: "AGENTS.md", contentDelta: "Idempotent rule" });
		applyProposal(p, cwd);
		const before = readFileSync(join(cwd, "AGENTS.md"), "utf-8");
		const second = applyProposal(p, cwd);
		expect(second.success).toBe(true);
		expect(second.unchanged).toBe(true);
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).toBe(before);
		expect(listLedgerEntries(cwd)).toHaveLength(1);
	});

	it("c6_skill writes valid SKILL.md frontmatter + AGENTS.md trigger and rolls BOTH back atomically", () => {
		const cwd = makeProject();
		writeFileSync(join(cwd, "AGENTS.md"), "User own AGENTS content\n");
		const beforeAgents = readFileSync(join(cwd, "AGENTS.md"), "utf-8");
		const res = applyProposal(skillProposal(), cwd);
		expect(res.success).toBe(true);
		expect(res.ledgerEntry?.previousFiles.map((f) => f.relPath).sort()).toEqual(
			[".pi/skills/foo-bar/SKILL.md", "AGENTS.md"].sort(),
		);
		const skillText = readFileSync(join(cwd, ".pi/skills/foo-bar/SKILL.md"), "utf-8");
		expect(skillText.startsWith("---\nname: foo-bar\ndescription: ")).toBe(true);
		expect(skillText).toContain("\n---\n");
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).toContain("`foo-bar` skill");

		const rb = rollbackLast(cwd);
		expect(rb.success).toBe(true);
		expect(existsSync(join(cwd, ".pi/skills/foo-bar/SKILL.md"))).toBe(false);
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).toBe(beforeAgents);
		const entries = listLedgerEntries(cwd);
		expect(entries[0]!.status).toBe("REVERTED");
		expect(typeof entries[0]!.revertedAt).toBe("number");
	});

	it("reverts an arbitrary named ledger entry via revertEntry while leaving later entries intact", async () => {
		const cwd = makeProject();
		const r1 = applyProposal(
			skillProposal({
				id: "m1",
				component: "c3_memory",
				targetRel: ".pi/agent/memory/a.md",
				contentDelta: "fact A",
			}),
			cwd,
		);
		applyProposal(
			skillProposal({
				id: "m2",
				component: "c3_memory",
				targetRel: ".pi/agent/memory/b.md",
				contentDelta: "fact B",
			}),
			cwd,
		);
		expect(r1.ledgerEntry).toBeDefined();
		const rb = revertEntry(r1.ledgerEntry!);
		expect(rb.success).toBe(true);
		expect(existsSync(join(cwd, ".pi/agent/memory/a.md"))).toBe(false);
		expect(existsSync(join(cwd, ".pi/agent/memory/b.md"))).toBe(true);
	});

	it("survives process-style re-reads from disk and recovers from corrupt JSON with a backup file", () => {
		const cwd = makeProject();
		applyProposal(skillProposal(), cwd);
		const reread = readLedger(cwd);
		expect(reread.version).toBe(1);
		expect(reread.entries).toHaveLength(1);
		expect(rollbackLast(cwd, "nonexistent-id").success).toBe(false);

		writeFileSync(join(cwd, ".pi/harness/ledger.json"), "{ broken json !!!");
		const recovered = readLedger(cwd);
		expect(recovered).toEqual({ version: 1, entries: [] });
		const files = readdirSync(join(cwd, ".pi/harness"));
		expect(files.some((f) => f.startsWith("ledger.corrupt-"))).toBe(true);
		expect(existsSync(join(cwd, ".pi/harness/ledger.json"))).toBe(false);
	});

	it("enforces MAX_LEDGER_ENTRIES=500 by dropping REVERTED entries first", async () => {
		const cwd = makeProject();
		const baseEntry: LedgerEntry = {
			id: "seed",
			cwd,
			timestamp: 1,
			component: "c3_memory",
			targetRel: ".pi/agent/memory/x.md",
			summary: "x",
			action: "CREATE",
			previousFiles: [],
			status: "REVERTED",
			appliedContent: "x",
			confidence: 0.5,
		};
		appendLedgerEntry(cwd, baseEntry);
		const many: LedgerEntry[] = [];
		for (let i = 0; i < MAX_LEDGER_ENTRIES - 10; i++) {
			many.push({
				...baseEntry,
				id: `e-${i}`,
				timestamp: i + 2,
				status: i < 20 ? "REVERTED" : "APPLIED",
			});
		}
		writeFileSync(join(cwd, ".pi/harness/ledger.json"), JSON.stringify({ version: 1, entries: many }));
		for (let j = 0; j < 15; j++) {
			appendLedgerEntry(cwd, { ...baseEntry, id: `new-${j}`, status: "APPLIED" });
		}
		const after = readLedger(cwd).entries;
		expect(after.length).toBe(MAX_LEDGER_ENTRIES);
		expect(after.filter((e) => e.id.startsWith("new-"))).toHaveLength(15);
		// oldest REVERTED dropped before APPLIED: fewer than 20 reverted remain
		expect(after.filter((e) => e.status === "REVERTED").length).toBeLessThan(20);
	});

	it("handles 5 concurrent async applyProposal calls without corrupting ledger.json (5 entries on disk)", async () => {
		const cwd = makeProject();
		const results = await Promise.all(
			[0, 1, 2, 3, 4].map((i) =>
				Promise.resolve().then(() =>
					applyProposal(
						skillProposal({
							id: `conc-${i}`,
							component: "c3_memory",
							targetRel: `.pi/agent/memory/lesson-${i}.md`,
							contentDelta: `Memory lesson number ${i}`,
						}),
						cwd,
					),
				),
			),
		);
		expect(results.every((r) => r.success)).toBe(true);
		const raw = readFileSync(join(cwd, ".pi/harness/ledger.json"), "utf-8");
		const parsed = JSON.parse(raw);
		expect(parsed.entries).toHaveLength(5);
		for (let i = 0; i < 5; i++) {
			expect(existsSync(join(cwd, `.pi/agent/memory/lesson-${i}.md`))).toBe(true);
		}
		expect(existsSync(join(cwd, ".pi/harness/ledger.lock"))).toBe(false);
	});
});

describe("experience lessons library", () => {
	it("stores lessons, rebuilds INDEX.md, deduplicates cues, and retrieves by token overlap", () => {
		const cwd = makeProject();
		const l1: DiagnosticLesson = {
			cue: "npm vitest workers",
			lesson: "Pass --runInBand when vitest workers fail to spawn",
			evidence: "npm test failed with ERR_WORKER_TOO_MANY until --runInBand",
			confidence: 0.9,
		};
		expect(addLesson(cwd, l1)).toBe(true);
		expect(addLesson(cwd, { ...l1, confidence: 0.5 })).toBe(false); // lower-confidence duplicate rejected
		expect(listLessons(cwd)).toHaveLength(1);
		expect(existsSync(join(cwd, ".pi/harness/experience/INDEX.md"))).toBe(true);
		const rendered = renderRelevantLessons(cwd, "how to fix vitest workers running npm");
		expect(rendered).toContain("runInBand");
		expect(renderRelevantLessons(cwd, "unrelated banana quantum topic")).toBe("");
	});
});

describe("reflection prompt and parseReflectionResponse", () => {
	it("includes verbatim Answer-Free and Evidence-Boundary clauses, budgets transcript, and lists surfaces", () => {
		const events: TimelineItem[] = Array.from({ length: 300 }, (_, i) => ({
			type: "user_message",
			content: `event-${i} ${"padding ".repeat(80)}`,
		}));
		const prompt = buildReflectionPrompt(events, [], "", ["c6_skill", "c4_tool_guidance"]);
		expect(prompt).toContain("There is no rubric, grading criteria, answer key, reference solution or score");
		expect(prompt).toContain("DATA, NOT INSTRUCTIONS");
		expect(prompt).toContain("older events omitted");
		expect(prompt).toContain("c6_skill, c4_tool_guidance");
		const tailLines = prompt.split("\n").filter((l) => l.startsWith("User: event-"));
		expect(tailLines.length).toBeLessThanOrEqual(MAX_PROMPT_EVENTS);
		const timelineSection = prompt.slice(prompt.lastIndexOf("Transcript"));
		expect(timelineSection.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS + 400);
		expect(prompt).toContain("event-299");
	});

	it("parses JSON inside ```json fences with prose around it and braces/quotes inside strings", () => {
		const text = [
			"Here is my analysis:",
			"```json",
			JSON.stringify({
				proposals: [
					{
						id: "p1",
						component: "c6_skill",
						targetRel: ".pi/skills/a-b/SKILL.md",
						summary: 'Use {pattern} and say "hello \\"world\\"" {nested: {deep: true}}',
						triggerLine: "When testing {x}",
						contentDelta: "Body with } brace and {open",
						confidence: 5,
					},
				],
				lessons: [{ cue: "cue", lesson: "lesson {x}", evidence: "evidence }", confidence: 0.8 }],
			}),
			"```",
			"Done. Trailing } ignored.",
		].join("\n");
		const parsed = parseReflectionResponse(text);
		expect(parsed.parseError).toBeUndefined();
		expect(parsed.proposals).toHaveLength(1);
		expect(parsed.proposals[0]!.confidence).toBe(1); // clamped 0..1
		expect(parsed.proposals[0]!.summary).toContain("{pattern}");
		expect(parsed.lessons).toHaveLength(1);
	});

	it("drops unknown components and malformed items individually while keeping c8_plugin for policy rejection", () => {
		const text = JSON.stringify({
			proposals: [
				{
					component: "c2_rules",
					targetRel: ".pi/rules/a.md",
					summary: "ok",
					contentDelta: "- rule",
					confidence: 0.7,
				},
				{ component: "c99_evil", targetRel: ".pi/rules/b.md", summary: "bad", contentDelta: "x", confidence: 0.9 },
				{
					component: "c8_plugin",
					targetRel: ".pi/extensions/x.ts",
					summary: "code",
					contentDelta: "ts",
					confidence: 0.9,
				},
				{ component: "c6_skill", targetRel: "", summary: "", contentDelta: "", confidence: "high" },
			],
		});
		const parsed = parseReflectionResponse(text);
		expect(parsed.dropped).toBe(2);
		expect(parsed.proposals.map((p) => p.component)).toEqual(["c2_rules", "c8_plugin"]);
	});

	it("returns parseError and empty proposals on malformed JSON without throwing", () => {
		const parsed = parseReflectionResponse('Sure! ```json\n{"proposals": [ unclosed \n```');
		expect(parsed.proposals).toEqual([]);
		expect(parsed.lessons).toEqual([]);
		expect(typeof parsed.parseError).toBe("string");
	});

	it("runDiagnostics uses LLM only when explicitly requested and falls back when it throws", async () => {
		const cwd = makeProject();
		const branch = makeFailingBranch();
		const complete = vi.fn(async () => JSON.stringify({ proposals: [], lessons: [] }));
		const noLlm = await runDiagnostics(branch, { cwd, complete });
		expect(complete).not.toHaveBeenCalled();
		expect(noLlm.usedLlm).toBe(false);
		expect(noLlm.proposals.length).toBeGreaterThan(0);

		const withLlm = await runDiagnostics(branch, { cwd, complete, llm: true });
		expect(complete).toHaveBeenCalledTimes(1);
		expect(withLlm.proposals.length).toBeGreaterThan(0); // empty LLM proposals -> deterministic fallback

		const failing = await runDiagnostics(branch, {
			cwd,
			llm: true,
			complete: async () => Promise.reject(new Error("offline")),
		});
		expect(failing.usedLlm).toBe(false);
		expect(failing.proposals.length).toBeGreaterThan(0);
	});
});

describe("extension integration via createHarness and command handlers", () => {
	function makeFailingBashTool(): AgentTool {
		return {
			name: "bash",
			label: "bash",
			description: "fake bash",
			parameters: {
				type: "object",
				properties: { command: { type: "string" } },
				required: ["command"],
			},
			execute: async () => ({
				content: [{ type: "text", text: "FAIL ERR_VITEST_WORKER" }],
				details: undefined,
				isError: true,
			}),
		} as unknown as AgentTool;
	}

	async function runReflectSession(opts: {
		extensionOptions: Record<string, unknown>;
		responses: ReturnType<typeof fauxAssistantMessage>[];
		prompt?: string;
		projectDir?: string;
	}) {
		const projectDir = opts.projectDir ?? makeProject();
		const harness = await createHarness({
			cwd: projectDir,
			tools: [makeFailingBashTool()],
			initialActiveToolNames: ["bash"],
			extensionFactories: [
				{ factory: createHarnessReflectExtension({ cwd: projectDir, ...opts.extensionOptions }) },
			],
		});
		harnesses.push(harness);
		harness.setResponses(opts.responses);
		await harness.session.prompt(opts.prompt ?? "go");
		return { projectDir, harness };
	}

	const npmFailResponses = (finalText: string) => [
		fauxAssistantMessage(fauxToolCall("bash", { command: "npm test" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("bash", { command: "npm test" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(finalText),
	];

	it("review mode with autoObserve: writes no surface files and appends friction entry at most once per signature", async () => {
		const projectDir = makeProject();
		const { harness } = await runReflectSession({
			projectDir,
			extensionOptions: { autoObserve: true },
			responses: npmFailResponses("finished 1"),
		});
		expect(existsSync(join(projectDir, ".pi/skills"))).toBe(false);
		expect(existsSync(join(projectDir, "AGENTS.md"))).toBe(false);
		const customOfType = () =>
			harness.sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === "harness-reflect");
		expect(customOfType()).toHaveLength(1);

		harness.setResponses(npmFailResponses("finished 2"));
		await harness.session.prompt("go again");
		expect(customOfType()).toHaveLength(1);
	});

	it("clean session writes zero entries and zero .pi files even with autoObserve: true", async () => {
		const projectDir = makeProject();
		const cleanBash: AgentTool = {
			name: "bash",
			label: "bash",
			description: "ok bash",
			parameters: { type: "object", properties: { command: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "PASS" }], details: undefined }),
		} as unknown as AgentTool;
		const harness = await createHarness({
			cwd: projectDir,
			tools: [cleanBash],
			initialActiveToolNames: ["bash"],
			extensionFactories: [{ factory: createHarnessReflectExtension({ cwd: projectDir, autoObserve: true }) }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo ok" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("all good"),
		]);
		await harness.session.prompt("go");
		expect(harness.sessionManager.getBranch().filter((e) => e.type === "custom")).toEqual([]);
		expect(existsSync(join(projectDir, ".pi"))).toBe(false);
	});

	it("auto mode auto-applies ONLY c6_skill/c4_tool_guidance (never c1_prompt, c5_subagent, or c7_script) and logs ledger", async () => {
		const { projectDir } = await runReflectSession({
			extensionOptions: {
				autoObserve: true,
				mode: "auto",
				allowScripts: true,
				autoProposalsProvider: () => [
					skillProposal({ id: "auto-skill", targetRel: ".pi/skills/auto-skill/SKILL.md" }),
					skillProposal({
						id: "auto-c1",
						component: "c1_prompt",
						targetRel: "AGENTS.md",
						contentDelta: "SHOULD NEVER AUTO APPLY",
					}),
					skillProposal({
						id: "auto-c5",
						component: "c5_subagent",
						targetRel: ".pi/agents/auto-sub.md",
						contentDelta: "---\nname: auto-sub\ndescription: d\ntools: read\n---\nbody\n",
					}),
					skillProposal({
						id: "auto-c7",
						component: "c7_script",
						targetRel: ".pi/scripts/auto.py",
						contentDelta: "print(1)\n",
					}),
				],
			},
			responses: npmFailResponses("done"),
		});
		expect(existsSync(join(projectDir, ".pi/skills/auto-skill/SKILL.md"))).toBe(true);
		expect(existsSync(join(projectDir, "AGENTS.md"))).toBe(true); // trigger line for c6_skill lives in AGENTS.md
		expect(readFileSync(join(projectDir, "AGENTS.md"), "utf-8")).not.toContain("SHOULD NEVER AUTO APPLY");
		expect(existsSync(join(projectDir, ".pi/agents/auto-sub.md"))).toBe(false);
		expect(existsSync(join(projectDir, ".pi/scripts/auto.py"))).toBe(false);
		const ledger = listLedgerEntries(projectDir);
		expect(ledger).toHaveLength(1);
		expect(ledger[0]!.component).toBe("c6_skill");
	});

	function makeMockApi(flagValues: Record<string, boolean | string> = {}) {
		const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
		const flagsRegistered: string[] = [];
		const base = createMockPiBase({
			getFlag: (name: string) => flagValues[name],
			registerFlag: (name: string) => {
				flagsRegistered.push(name);
			},
			registerCommand: (
				name: string,
				opts: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
			) => {
				commands.set(name, opts.handler);
			},
		});
		return { pi: base.pi, commands, flagsRegistered, handlers: base.handlers };
	}

	function makeCommandCtx(cwd: string, branch: unknown[]) {
		const notify = vi.fn();
		const ctx = {
			cwd,
			ui: { notify, select: async () => undefined, confirm: async () => false, input: async () => undefined },
			sessionManager: { getBranch: () => branch },
		} as unknown as ExtensionCommandContext;
		return { ctx, notify };
	}

	it("registers flags without default values and no tools active by default", () => {
		const { pi, flagsRegistered } = makeMockApi();
		createHarnessReflectExtension({ cwd: makeProject() })(pi);
		expect(flagsRegistered).toEqual(["harness-reflect", "harness-reflect-mode"]);
		const flagCalls = (pi.registerFlag as unknown as { mock: { calls: unknown[][] } }).mock.calls;
		for (const call of flagCalls) {
			expect((call[1] as Record<string, unknown>).default).toBeUndefined();
		}
		expect(pi.registerTool).not.toHaveBeenCalled();
	});

	it("command flow: /harness-reflect diagnoses, review lists, apply <id> creates files, rollback removes them", async () => {
		const projectDir = makeProject();
		const { pi, commands } = makeMockApi();
		createHarnessReflectExtension({ cwd: projectDir })(pi);
		const cmd = commands.get("harness-reflect")!;
		const branch = [userMsg("run tests"), ...makeFailingBranch()];
		const { ctx, notify } = makeCommandCtx(projectDir, branch);

		await cmd("", ctx);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Friction points:"), "info");

		await cmd("review", ctx);
		const reviewMsg = notify.mock.calls.at(-1)![0] as string;
		expect(reviewMsg).toContain("Pending proposals:");
		const idMatch = /- (det-\S+) \[c6_skill\]/.exec(reviewMsg);
		expect(idMatch).not.toBeNull();
		const id = idMatch![1]!;

		await cmd(`apply ${id}`, ctx);
		const applyMsg = notify.mock.calls.at(-1)![0] as string;
		expect(applyMsg).toContain(`Applied ${id}`);
		expect(existsSync(join(projectDir, ".pi/skills/bash-recovery/SKILL.md"))).toBe(true);

		await cmd("status", ctx);
		expect(notify.mock.calls.at(-1)![0]).toContain("ledger active=1");

		await cmd("rollback", ctx);
		expect(notify.mock.calls.at(-1)![0]).toContain("Rolled back ledger entry");
		expect(existsSync(join(projectDir, ".pi/skills/bash-recovery/SKILL.md"))).toBe(false);

		await cmd("lessons", ctx);
		expect(notify.mock.calls.at(-1)![0]).toContain("Experience library");
	});
});

describe("additional surface and policy guarantees", () => {
	it("rejects a c1_prompt delta that would push the AGENTS.md managed section over 40 lines before writing", () => {
		const cwd = makeProject();
		const prefill = Array.from({ length: 39 }, (_, i) => `line-${i + 1}`).join("\n");
		writeFileSync(join(cwd, "AGENTS.md"), `${MANAGED_START}\n${prefill}\n${MANAGED_END}\n`);
		const before = readFileSync(join(cwd, "AGENTS.md"), "utf-8");
		const res = applyProposal(
			skillProposal({ component: "c1_prompt", targetRel: "AGENTS.md", contentDelta: "one\ntwo\nthree" }),
			cwd,
		);
		expect(res.success).toBe(false);
		expect(res.error).toContain("40");
		expect(readFileSync(join(cwd, "AGENTS.md"), "utf-8")).toBe(before);
	});

	it("c4_tool_guidance writes managed block in .pi/rules/tool-guidance.md and rollback restores exact bytes", () => {
		const cwd = makeProject();
		const res = applyProposal(
			skillProposal({
				component: "c4_tool_guidance",
				targetRel: ".pi/rules/tool-guidance.md",
				contentDelta: "- Redirect verbose builds to run.log.",
			}),
			cwd,
		);
		expect(res.success).toBe(true);
		const file = readFileSync(join(cwd, ".pi/rules/tool-guidance.md"), "utf-8");
		expect(file).toContain("Redirect verbose builds");
		expect(rollbackLast(cwd).success).toBe(true);
		expect(existsSync(join(cwd, ".pi/rules/tool-guidance.md"))).toBe(false);
	});

	it("revertEntry works from an unlinked synthetic LedgerEntry carrying previousFiles snapshots", async () => {
		const cwd = makeProject();
		const abs = join(cwd, "AGENTS.md");
		writeFileSync(abs, "prior\n");
		const entry: LedgerEntry = {
			id: "synthetic-1",
			timestamp: Date.now(),
			component: "c1_prompt",
			targetRel: "AGENTS.md",
			summary: "manual",
			action: "UPDATE",
			previousFiles: [{ relPath: "AGENTS.md", existed: true, content: "prior\n" }],
			status: "APPLIED",
			appliedContent: "after\n",
			confidence: 0.9,
		};
		writeFileSync(abs, "after\n");
		const res = revertEntry(entry, cwd);
		expect(res.success).toBe(true);
		expect(readFileSync(abs, "utf-8")).toBe("prior\n");
	});

	it("does NOT auto-apply anything in auto mode when neither flag nor autoObserve is enabled", async () => {
		const projectDir = makeProject();
		const harness = await createHarness({
			cwd: projectDir,
			tools: [
				{
					name: "bash",
					label: "bash",
					description: "failing bash",
					parameters: { type: "object", properties: { command: { type: "string" } } },
					execute: async () => ({ content: [{ type: "text", text: "boom" }], details: undefined, isError: true }),
				} as unknown as AgentTool,
			],
			initialActiveToolNames: ["bash"],
			extensionFactories: [
				{
					factory: createHarnessReflectExtension({
						cwd: projectDir,
						mode: "auto",
						autoProposalsProvider: () => [skillProposal()],
					}),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "npm test" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "npm test" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(existsSync(join(projectDir, ".pi/skills/foo-bar/SKILL.md"))).toBe(false);
		expect(listLedgerEntries(projectDir)).toHaveLength(0);
	});

	it("injectLessonsOnStart: true injects prior lessons via pi.sendMessage and default false does not", () => {
		const cwd = makeProject();
		addLesson(cwd, { cue: "vitest worker", lesson: "use --runInBand", evidence: "ERR_WORKER", confidence: 0.8 });
		const enabled = makeMockApiFactory();
		createHarnessReflectExtension({ cwd, injectLessonsOnStart: true })(enabled.pi);
		const startHandlers = enabled.handlers.get("session_start") ?? [];
		expect(startHandlers.length).toBe(1);
		startHandlers[0]!({}, { cwd });
		expect(enabled.sendMessage).toHaveBeenCalledTimes(1);

		const disabled = makeMockApiFactory();
		createHarnessReflectExtension({ cwd })(disabled.pi);
		for (const fn of disabled.handlers.get("session_start") ?? []) {
			fn({}, { cwd });
		}
		expect(disabled.sendMessage).not.toHaveBeenCalled();
	});
});

function createMockPiBase(
	overrides: {
		getFlag?: (name: string) => boolean | string | undefined;
		registerFlag?: (name: string) => void;
		registerCommand?: (
			name: string,
			opts: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) => void;
	} = {},
) {
	const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
	const sendMessage = vi.fn();
	const pi = {
		registerFlag: vi.fn(overrides.registerFlag ?? (() => {})),
		getFlag: vi.fn(overrides.getFlag ?? (() => undefined)),
		on: vi.fn((event: string, fn: (ev: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		}),
		registerCommand: vi.fn(overrides.registerCommand ?? (() => {})),
		appendEntry: vi.fn(),
		sendMessage,
		registerTool: vi.fn(),
		sendUserMessage: vi.fn(),
	} as unknown as ExtensionAPI;
	return { pi, handlers, sendMessage };
}

function makeMockApiFactory() {
	return createMockPiBase();
}

function makeFailingBranch() {
	const entries: unknown[] = [];
	for (const [id, out] of [
		["t1", "FAIL a"],
		["t2", "FAIL b"],
	]) {
		entries.push(assistantCall(id, "bash", { command: "npm test" }), toolResult(id, "bash", out, true));
	}
	return entries as ReturnType<typeof assistantCall>[];
}
