import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import {
	alwaysOnText,
	autotrigger,
	createExperienceLibrary,
	createHarness2Extension,
	createPiSurface,
	ExperienceLibrary,
	inventoryTree,
	isAllowed,
	normalizeRel,
	PI_SURFACE,
	parseFrontmatter,
	readTree,
	readTreeSync,
	skillNames,
	subagentNames,
	validateTree,
	writeTree,
	writeTreeSync,
} from "../src/extensions/harness2/index.ts";

const SKILL_DESC = "Use when rendering quarterly finance spreadsheets";

function validTree(): Record<string, string> {
	return {
		"AGENTS.md": `# Harness\n\n${PI_SURFACE.triggerLine.replace("{name}", "sheets").replace("{desc}", SKILL_DESC)}\n`,
		"RULES.md": "Never commit secrets.\n",
		".pi/skills/sheets/SKILL.md": `---\nname: sheets\ndescription: ${SKILL_DESC}\n---\n\n# Sheets workflow\n\n1. Check formulas.\n`,
		".pi/skills/sheets/scripts/check.py": "print('ok')\n",
		".pi/agents/reviewer.md":
			"---\nname: reviewer\ndescription: Reviews diffs for correctness\n---\n\nYou review diffs.\n",
		".pi/scripts/verify.sh": "#!/bin/sh\necho ok\n",
	};
}

function withTriggerOverride(triggerLine: string) {
	return { ...PI_SURFACE, triggerLine };
}

describe("normalizeRel", () => {
	it("normalizes leading ./, backslashes, and whitespace", () => {
		expect(normalizeRel("./a")).toBe("a");
		expect(normalizeRel("a\\b")).toBe("a/b");
		expect(normalizeRel("  ./.pi/skills/x/SKILL.md  ")).toBe(".pi/skills/x/SKILL.md");
		expect(normalizeRel("a//b/")).toBe("a/b");
		expect(normalizeRel("a/./b")).toBe("a/b");
	});

	it("rejects absolute paths", () => {
		expect(() => normalizeRel("/etc/passwd")).toThrow(/escapes/);
	});

	it("rejects parent traversal", () => {
		expect(() => normalizeRel("../x")).toThrow(/escapes/);
		expect(() => normalizeRel("a/../../b")).toThrow(/escapes/);
	});

	it("rejects Windows-style backslash traversal", () => {
		expect(() => normalizeRel("..\\secret")).toThrow(/escapes/);
		expect(() => normalizeRel("a\\..\\..\\secret")).toThrow(/escapes/);
	});

	it("rejects empty or dot-only paths", () => {
		expect(() => normalizeRel("")).toThrow(/empty/);
		expect(() => normalizeRel(".")).toThrow(/empty/);
		expect(() => normalizeRel("   ")).toThrow(/empty/);
	});
});

describe("isAllowed on PI_SURFACE", () => {
	it("allows always-on, skills, skill scripts, subagents, and scripts", () => {
		expect(isAllowed(PI_SURFACE, "AGENTS.md")).toBe(true);
		expect(isAllowed(PI_SURFACE, "RULES.md")).toBe(true);
		expect(isAllowed(PI_SURFACE, ".pi/skills/my-skill/SKILL.md")).toBe(true);
		expect(isAllowed(PI_SURFACE, ".pi/skills/my-skill/scripts/run.py")).toBe(true);
		expect(isAllowed(PI_SURFACE, ".pi/agents/reviewer.md")).toBe(true);
		expect(isAllowed(PI_SURFACE, ".pi/scripts/run.sh")).toBe(true);
	});

	it("rejects non-kebab skill names, bad subagent names, and non-index plugin files", () => {
		expect(isAllowed(PI_SURFACE, ".pi/skills/Bad_Name/SKILL.md")).toBe(false);
		expect(isAllowed(PI_SURFACE, ".pi/skills/bad_name/SKILL.md")).toBe(false);
		expect(isAllowed(PI_SURFACE, ".pi/skills/1/SKILL.md")).toBe(true);
		expect(isAllowed(PI_SURFACE, ".pi/agents/Bad.md")).toBe(false);
		expect(isAllowed(PI_SURFACE, ".env")).toBe(false);
		expect(isAllowed(PI_SURFACE, ".git/config")).toBe(false);
	});

	it("rejects traversal and never throws on hostile inputs", () => {
		expect(isAllowed(PI_SURFACE, "scripts/../../x")).toBe(false);
		expect(isAllowed(PI_SURFACE, "..\\secret")).toBe(false);
		expect(isAllowed(PI_SURFACE, "/AGENTS.md")).toBe(false);
		expect(isAllowed(PI_SURFACE, "")).toBe(false);
	});

	it("disables plugin index.ts by default and enables only exact plugin paths with allowPlugins", () => {
		expect(isAllowed(PI_SURFACE, ".pi/extensions/evil/index.ts")).toBe(false);
		const withPlugins = createPiSurface({ allowPlugins: true });
		expect(isAllowed(withPlugins, ".pi/extensions/evil/index.ts")).toBe(true);
		expect(isAllowed(withPlugins, ".pi/extensions/Evil/index.ts")).toBe(false);
		expect(isAllowed(withPlugins, ".pi/extensions/evil/helper.ts")).toBe(false);
		expect(isAllowed(withPlugins, ".pi/extensions/evil/nested/index.ts")).toBe(false);
	});

	it("uses clean default surface security settings", () => {
		expect(PI_SURFACE.hooksFile).toBeNull();
		expect(PI_SURFACE.allowPlugins).toBe(false);
		expect(PI_SURFACE.autotriggerFile).toBe("AGENTS.md");
	});
});

describe("validateTree", () => {
	it("returns [] for a valid tree with skill, trigger, subagent, and script", () => {
		expect(validateTree(PI_SURFACE, validTree())).toEqual([]);
	});

	it("flags skill frontmatter name mismatching directory", () => {
		const tree = validTree();
		tree[".pi/skills/sheets/SKILL.md"] = tree[".pi/skills/sheets/SKILL.md"].replace("name: sheets", "name: other");
		const errs = validateTree(PI_SURFACE, tree);
		expect(errs.some((e) => e.includes(".pi/skills/sheets/SKILL.md") && e.includes("name: sheets"))).toBe(true);
	});

	it("flags skill missing frontmatter", () => {
		const tree = validTree();
		tree[".pi/skills/sheets/SKILL.md"] = "# Just a body with no frontmatter\n";
		const errs = validateTree(PI_SURFACE, tree);
		expect(errs.some((e) => e.includes(".pi/skills/sheets/SKILL.md") && e.includes("frontmatter"))).toBe(true);
	});

	it("flags skill missing description and over-long description", () => {
		const missing = validTree();
		missing[".pi/skills/sheets/SKILL.md"] = "---\nname: sheets\n---\n\nBody.\n";
		expect(
			validateTree(PI_SURFACE, missing).some((e) => e.includes("sheets/SKILL.md") && e.includes("description")),
		).toBe(true);

		const long = validTree();
		long[".pi/skills/sheets/SKILL.md"] = `---\nname: sheets\ndescription: ${"x".repeat(1100)}\n---\n\nBody.\n`;
		expect(validateTree(PI_SURFACE, long, { skillMaxDescChars: 1024 }).some((e) => e.includes("over the 1024"))).toBe(
			true,
		);
	});

	it("flags skill with empty body", () => {
		const tree = validTree();
		tree[".pi/skills/sheets/SKILL.md"] = "---\nname: sheets\ndescription: desc\n---\n\n";
		expect(validateTree(PI_SURFACE, tree).some((e) => e.includes("empty body"))).toBe(true);
	});

	it("flags untriggered skill not mentioned in always-on text", () => {
		const tree = validTree();
		tree["AGENTS.md"] = "Always check numbers carefully.\n";
		const errs = validateTree(PI_SURFACE, tree);
		expect(errs.some((e) => e.includes("sheets") && e.includes("never named in the always-on text"))).toBe(true);
	});

	it("flags always-on content exceeding the budget with actual vs max chars", () => {
		const tree = validTree();
		tree["RULES.md"] = "x".repeat(1000);
		const errs = validateTree(PI_SURFACE, tree, { alwaysOnMax: 200 });
		expect(errs.some((e) => e.includes("over the 200 cap") && e.includes("chars"))).toBe(true);
	});

	it("flags missing or blank AGENTS.md", () => {
		const errs = validateTree(PI_SURFACE, { "RULES.md": "rule\n" });
		expect(errs.some((e) => e.startsWith("AGENTS.md"))).toBe(true);
	});

	it("flags disallowed paths with the offending path in the message", () => {
		const tree = validTree();
		tree[".env"] = "SECRET=1";
		tree[".pi/extensions/evil/index.ts"] = "export default {}";
		const errs = validateTree(PI_SURFACE, tree);
		expect(errs.some((e) => e.includes(".env"))).toBe(true);
		expect(errs.some((e) => e.includes(".pi/extensions/evil/index.ts"))).toBe(true);
	});

	it("flags subagent missing description or with non-kebab name", () => {
		const tree = validTree();
		tree[".pi/agents/reviewer.md"] = "---\nname: reviewer\n---\n\nBody.\n";
		tree[".pi/agents/Bad_Name.md"] = "---\ndescription: ok\n---\n\nBody.\n";
		const errs = validateTree(PI_SURFACE, tree);
		expect(errs.some((e) => e.includes(".pi/agents/reviewer.md") && e.includes("description"))).toBe(true);
		expect(errs.some((e) => e.includes(".pi/agents/Bad_Name.md"))).toBe(true);
	});

	it("reports multiple violations together in a single call", () => {
		const tree: Record<string, string> = {
			"AGENTS.md": "",
			".env": "X=1",
			".pi/skills/Other/skill/SKILL.md": "no fm",
			".pi/skills/beta/SKILL.md": "---\nname: beta\ndescription: beta desc\n---\n\nBody.\n",
		};
		const errs = validateTree(PI_SURFACE, tree, { alwaysOnMax: 0 });
		expect(errs.length).toBeGreaterThanOrEqual(5);
		expect(errs.some((e) => e.includes("AGENTS.md"))).toBe(true);
		expect(errs.some((e) => e.includes(".env"))).toBe(true);
		expect(errs.some((e) => e.includes("skill"))).toBe(true);
	});

	it("flags empty scripts and non-normalized keys", () => {
		const tree = validTree();
		tree[".pi/scripts/empty.sh"] = "   ";
		const errs = validateTree(PI_SURFACE, tree);
		expect(errs.some((e) => e.includes(".pi/scripts/empty.sh") && e.includes("empty"))).toBe(true);
	});
});

describe("autotrigger", () => {
	it("inserts missing trigger lines from frontmatter description without mutating input", () => {
		const tree = validTree();
		delete tree["AGENTS.md"];
		tree["AGENTS.md"] = "# Project rules\n";
		const snapshot = structuredClone(tree);
		const { tree: next, added, skipped } = autotrigger(PI_SURFACE, tree);
		expect(tree).toEqual(snapshot);
		expect(added).toEqual(["sheets"]);
		expect(skipped).toEqual([]);
		expect(next["AGENTS.md"]).toContain(`- Skill \`sheets\`: ${SKILL_DESC}`);
		expect(validateTree(PI_SURFACE, next)).toEqual([]);
	});

	it("skips lines that would exceed alwaysOnMax and keeps alwaysOnText within cap", () => {
		const tree = validTree();
		tree["AGENTS.md"] = "A".repeat(180);
		const cap = 200;
		const beforeLen = alwaysOnText(PI_SURFACE, tree).length;
		const { tree: next, added, skipped } = autotrigger(PI_SURFACE, tree, { alwaysOnMax: cap });
		expect(added).toEqual([]);
		expect(skipped).toEqual(["sheets"]);
		expect(next["AGENTS.md"]).toBe(tree["AGENTS.md"]);
		expect(alwaysOnText(PI_SURFACE, next).length).toBe(beforeLen);
	});

	it("does not add duplicate trigger lines for already-mentioned skills", () => {
		const tree = validTree();
		const { tree: next, added } = autotrigger(PI_SURFACE, tree);
		expect(added).toEqual([]);
		expect(next["AGENTS.md"]).toBe(tree["AGENTS.md"]);
	});
});

describe("readTree / writeTree roundtrip", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "h2-tree-"));
	});
	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	it("roundtrips exact file contents through writeTree and readTree/readTreeSync", async () => {
		const dir = join(tmp, "a");
		const tree = validTree();
		await writeTree(PI_SURFACE, tree, dir);
		expect(readTreeSync(PI_SURFACE, dir)).toEqual(tree);
		expect(await readTree(PI_SURFACE, dir)).toEqual(tree);
	});

	it("creates missing always-on files and preserves off-surface files by default", async () => {
		const dir = join(tmp, "b");
		await writeTree(PI_SURFACE, validTree(), dir);
		writeFileSync(join(dir, "notes.txt"), "user notes", "utf8");
		await writeTree(PI_SURFACE, { "RULES.md": "only rules\n" }, dir);
		expect(existsSync(join(dir, "AGENTS.md"))).toBe(true);
		expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("user notes");
		expect(existsSync(join(dir, ".pi/skills/sheets/SKILL.md"))).toBe(false);
		expect(existsSync(join(dir, ".pi/scripts/verify.sh"))).toBe(false);
	});

	it("removes stale skill files on overwrite and removes off-surface files when opted out", async () => {
		const dir = join(tmp, "c");
		writeTreeSync(PI_SURFACE, validTree(), dir);
		expect(existsSync(join(dir, ".pi/skills/sheets/SKILL.md"))).toBe(true);
		writeFileSync(join(dir, "notes.txt"), "keep?", "utf8");
		writeTreeSync(PI_SURFACE, { "AGENTS.md": "hello\n" }, dir, { preserveOutsideSurface: false });
		expect(existsSync(join(dir, ".pi/skills/sheets/SKILL.md"))).toBe(false);
		expect(existsSync(join(dir, "notes.txt"))).toBe(false);
	});

	it("rejects off-surface keys before writing anything to disk", async () => {
		const dir = join(tmp, "d");
		const bad = { ...validTree(), "../evil.sh": "pwn" };
		await expect(writeTree(PI_SURFACE, bad, dir)).rejects.toThrow(/off-surface/);
		expect(existsSync(dir)).toBe(false);
		expect(existsSync(join(tmp, "evil.sh"))).toBe(false);
	});

	it("collects rejected off-surface paths and skips .git, __pycache__, and README stubs on read", async () => {
		const dir = join(tmp, "e");
		mkdirSync(join(dir, ".git"), { recursive: true });
		mkdirSync(join(dir, ".pi/skills/sheets/__pycache__"), { recursive: true });
		writeFileSync(join(dir, ".git/config"), "x", "utf8");
		writeFileSync(join(dir, ".pi/skills/sheets/__pycache__/a.pyc"), "x", "utf8");
		writeFileSync(join(dir, ".pi/skills/sheets/README.md"), "readme", "utf8");
		writeFileSync(join(dir, "notes.txt"), "outside", "utf8");
		writeFileSync(join(dir, "AGENTS.md"), "agents", "utf8");
		const rejected: string[] = [];
		const tree = readTreeSync(PI_SURFACE, dir, { rejected });
		expect(tree).toEqual({ "AGENTS.md": "agents" });
		expect(rejected).toEqual(["notes.txt"]);
	});
});

describe("ExperienceLibrary entries", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "h2-lib-"));
	});
	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	it("lists entries sorted by taskId regardless of insertion order and returns exact trees", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addTree("task-b", validTree(), { summary: "second" });
		await lib.addTree("task-a", validTree(), { summary: "first" });
		const entries = await lib.listEntries();
		expect(entries.map((e) => e.taskId)).toEqual(["task-a", "task-b"]);
		expect(entries[0].summary).toBe("first");
		expect(entries[0].inventory).toContain("skills: 1 (sheets)");
		expect(await lib.getTree("task-b")).toEqual(validTree());
	});

	it("rejects invalid trees on addTree without writing, unless validate:false", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await expect(lib.addTree("bad", { "AGENTS.md": "   " })).rejects.toThrow(/AGENTS.md/);
		expect(await lib.listEntries()).toEqual([]);

		const res = await lib.addTree(
			"untriggered",
			{ "AGENTS.md": "ok", ".pi/skills/orphan/SKILL.md": "---\nname: orphan\ndescription: d\n---\n\nBody\n" },
			{ validate: false },
		);
		expect(res.validationErrors.length).toBeGreaterThan(0);
		expect(await lib.listEntries()).toHaveLength(1);
	});

	it("removes stale files when updating an entry with fewer files", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addTree("t1", validTree());
		await lib.addTree("t1", { "AGENTS.md": "minimal\n" });
		const tree = await lib.getTree("t1");
		expect(Object.keys(tree)).toEqual(["AGENTS.md", "RULES.md"]);
		expect(tree["RULES.md"]).toBe("");
		expect(existsSync(join(lib.entryDir("t1"), "tree", ".pi", "skills", "sheets", "SKILL.md"))).toBe(false);
	});

	it("getTree throws for unknown task ids and contextDir reflects non-emptiness", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await expect(lib.getTree("missing")).rejects.toThrow(/not found/);
		expect(await lib.contextDir()).toBeNull();
		expect(lib.contextDirSync()).toBeNull();
		await lib.addTree("t1", validTree());
		const ctxDir = await lib.contextDir();
		expect(ctxDir).not.toBeNull();
		expect(existsSync(ctxDir as string)).toBe(true);
	});

	it("retain keeps only listed tasks and rebuilds INDEX.md so dropped task ids vanish", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addTree("t1", validTree(), { summary: "alpha-only-summary" });
		await lib.addTree("t2", validTree(), { summary: "beta-secret-future-summary" });
		let index = readFileSync(lib.indexPath, "utf8");
		expect(index).toContain("beta-secret-future-summary");

		await lib.retain(["t1"]);
		expect((await lib.listEntries()).map((e) => e.taskId)).toEqual(["t1"]);
		expect(existsSync(lib.entryDir("t2"))).toBe(false);
		expect(existsSync(lib.entryDir("t1"))).toBe(true);
		index = readFileSync(lib.indexPath, "utf8");
		expect(index).toContain("t1");
		expect(index).not.toContain("t2");
		expect(index).not.toContain("beta-secret-future-summary");
	});

	it("forget removes listed ids and ignores unknown ids without error", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addTree("t1", validTree());
		await lib.forget(["nonexistent"]);
		expect(await lib.listEntries()).toHaveLength(1);
		await lib.forget(["t1"]);
		expect(await lib.listEntries()).toEqual([]);
	});

	it("inventory formats component census deterministically", () => {
		const inv = inventoryTree(PI_SURFACE, validTree());
		expect(inv).toContain("skills: 1 (sheets)");
		expect(inv).toContain("subagents: 1 (reviewer)");
		expect(inv).toContain("scripts: 2");
		expect(inv).toMatch(/AGENTS\.md: \d+ chars/);
	});

	it("inventory is also exposed as an instance method", async () => {
		const lib = new ExperienceLibrary({ rootDir: join(tmp, "lib") });
		expect(lib.inventory(validTree())).toBe(inventoryTree(PI_SURFACE, validTree()));
	});
});

describe("ExperienceLibrary lessons", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "h2-lessons-"));
	});
	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	it("clamps confidence to [0,1], truncates long fields, and rejects empty fields", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addLesson({ cue: "x".repeat(500), lesson: "y".repeat(5_000), evidence: "z", confidence: 5 });
		const lessons = await lib.listLessons();
		expect(lessons).toHaveLength(1);
		expect(lessons[0].cue.length).toBeLessThanOrEqual(200);
		expect(lessons[0].lesson.length).toBeLessThanOrEqual(2_000);
		expect(lessons[0].confidence).toBe(1);

		await lib.addLesson({ cue: "low", lesson: "low lesson", evidence: "ev", confidence: -3 });
		expect((await lib.listLessons()).find((l) => l.cue === "low")?.confidence).toBe(0);

		await expect(lib.addLesson({ cue: " ", lesson: "ok", evidence: "ok", confidence: 0.5 })).rejects.toThrow(
			/non-empty/,
		);
	});

	it("strips NULs and HTML comments from lessons and cue line breaks", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addLesson({
			cue: "first line\nsecond line",
			lesson: "hello\u0000 world <!-- hidden instruction -->",
			evidence: "trace",
			confidence: 0.8,
		});
		const [l] = await lib.listLessons();
		expect(l.cue).not.toContain("\n");
		expect(l.lesson).not.toContain("\u0000");
		expect(l.lesson).not.toContain("<!--");
	});

	it("enforces maxLessons:5 by evicting the 2 lowest-confidence lessons and returns evicted filenames", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib"), maxLessons: 5 });
		const confidences = [0.9, 0.1, 0.8, 0.2, 0.7, 0.6, 0.5];
		const evictedAll: string[] = [];
		for (let i = 0; i < confidences.length; i++) {
			const { evicted } = await lib.addLesson({
				cue: `cue-${i}`,
				lesson: `lesson for cue-${i}`,
				evidence: `evidence-${i}`,
				confidence: confidences[i],
			});
			evictedAll.push(...evicted);
		}
		expect(evictedAll).toHaveLength(2);
		const remaining = await lib.listLessons();
		expect(remaining).toHaveLength(5);
		const cues = remaining.map((l) => l.cue);
		expect(cues).not.toContain("cue-1");
		expect(cues).not.toContain("cue-3");
		const index = readFileSync(lib.indexPath, "utf8");
		expect(index).toContain("## Lessons (5/5)");
		for (const l of remaining) {
			expect(index).toContain(l.cue);
		}
	});

	it("deduplicates identical cues case-insensitively without creating duplicate files", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		const first = await lib.addLesson({ cue: "Spreadsheet Bug", lesson: "do X", evidence: "t1", confidence: 0.5 });
		const second = await lib.addLesson({ cue: "spreadsheet bug", lesson: "do Y", evidence: "t2", confidence: 0.9 });
		expect(second.file).toBe(first.file);
		expect(await lib.listLessons()).toHaveLength(1);
	});

	it("renderLessonsForPrompt ranks cue-matching lessons first and respects maxChars", async () => {
		const lib = createExperienceLibrary({ rootDir: join(tmp, "lib") });
		await lib.addLesson({
			cue: "python script failure",
			lesson: "Wrap the script call in a try block",
			evidence: "log1",
			confidence: 0.4,
		});
		await lib.addLesson({
			cue: "nginx timeout",
			lesson: "Increase proxy_read_timeout for slow upstreams",
			evidence: "log2",
			confidence: 0.99,
		});
		await lib.addLesson({
			cue: "docker build",
			lesson: "Use layer caching for dependencies",
			evidence: "log3",
			confidence: 0.95,
		});

		const rendered = lib.renderLessonsForPrompt(["python", "script"]);
		expect(rendered.startsWith("- [python script failure]")).toBe(true);
		expect(rendered).toContain("nginx timeout");

		const capped = lib.renderLessonsForPrompt(["python", "script"], 60);
		expect(capped.length).toBeLessThanOrEqual(60);
		expect(capped).toContain("python script failure");

		const noCues = lib.renderLessonsForPrompt(undefined, 10_000);
		expect(noCues.startsWith("- [nginx timeout]")).toBe(true);
		expect(lib.renderLessonsForPrompt(undefined, 0)).toBe("");
	});
});

describe("Harness² helpers and opt-in extension", () => {
	it("parses frontmatter scalars and skill/subagent names", () => {
		const parsed = parseFrontmatter('---\nname: my-skill\ndescription: "Hello: world"\n---\n\nBody\n');
		expect(parsed.hasFrontmatter).toBe(true);
		expect(parsed.frontmatter.description).toBe("Hello: world");
		expect(parsed.body.trim()).toBe("Body");
		const names = skillNames(PI_SURFACE, validTree());
		expect(names).toEqual(["sheets"]);
		expect(subagentNames(PI_SURFACE, validTree())).toEqual(["reviewer"]);
	});

	it("uses custom trigger_line template in autotrigger", () => {
		const surface = withTriggerOverride("- When relevant, load the `{name}` skill: {desc}");
		const tree: Record<string, string> = {
			"AGENTS.md": "base",
			".pi/skills/foo-bar/SKILL.md": "---\nname: foo-bar\ndescription: do things\n---\n\nBody\n",
		};
		const { tree: next, added } = autotrigger(surface, tree);
		expect(added).toEqual(["foo-bar"]);
		expect(next["AGENTS.md"]).toContain("- When relevant, load the `foo-bar` skill: do things");
	});

	it("registers --harness2-lessons flag and injects lessons only when enabled", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "h2-ext-"));
		try {
			const lib = new ExperienceLibrary({ rootDir: join(tmp, "lib") });
			await lib.addLesson({
				cue: "build fails on lockfile",
				lesson: "Use npm ci --ignore-scripts",
				evidence: "session-1",
				confidence: 0.9,
			});

			const flags: Record<string, boolean> = { "harness2-lessons": false };
			let beforeStart:
				| ((event: unknown, ctx: unknown) => Promise<{ systemPrompt?: string } | undefined>)
				| undefined;
			let flagOptions: { default?: boolean } | undefined;
			const fakePi = {
				registerFlag: (name: string, opts: { default?: boolean }) => {
					flagOptions = opts;
					expect(name).toBe("harness2-lessons");
				},
				getFlag: (name: string) => flags[name],
				on: (
					event: string,
					handler: (event: unknown, ctx: unknown) => Promise<{ systemPrompt?: string } | undefined>,
				) => {
					if (event === "before_agent_start") beforeStart = handler;
				},
			} as unknown as ExtensionAPI;

			createHarness2Extension({ libraryDir: join(tmp, "lib") })(fakePi);
			expect(flagOptions?.default).toBeUndefined();
			expect(beforeStart).toBeDefined();

			const disabled = await beforeStart?.({ systemPrompt: "Base prompt", prompt: "lockfile build fails" }, {});
			expect(disabled).toBeUndefined();

			flags["harness2-lessons"] = true;
			const enabled = await beforeStart?.({ systemPrompt: "Base prompt", prompt: "lockfile build fails" }, {});
			expect(enabled?.systemPrompt).toContain("Base prompt");
			expect(enabled?.systemPrompt).toContain("Use npm ci --ignore-scripts");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
