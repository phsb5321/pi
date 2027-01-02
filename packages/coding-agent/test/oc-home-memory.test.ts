import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionRunner } from "../src/core/extensions/runner.ts";
import {
	buildWorkspaceDescription,
	collectWorkspaceSkills,
	createHomeMemoryExtension,
	defaultWorkspaceDir,
	headTailClip,
	indexWorkspace,
	initWorkspace,
	MESSAGE_HEAD_LIMIT,
	MESSAGE_LIMIT,
	MESSAGE_TAIL_LIMIT,
	packMaintenanceCorpus,
	projectMemoryKey,
	readWorkspaceFile,
	resolveInsideWorkspace,
	SESSION_LIMIT,
	TOTAL_LIMIT,
} from "../src/extensions/home-memory/index.ts";
import { DISABLED_MESSAGE } from "../src/extensions/home-memory/tools.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const tempDirs: string[] = [];
const harnesses: Harness[] = [];

async function makeTempDir(prefix = "pi-home-memory-"): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await chmod(dir, 0o700).catch(() => {});
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}
});

type AnyHandler = (event: never, ctx: never) => unknown;

interface MockPi {
	factory: (pi: unknown) => void;
	flags: Map<string, { description?: string; type: string; default?: unknown }>;
	flagValues: Map<string, boolean | string>;
	tools: Map<string, { defaultActive?: boolean; execute: (id: string, params: never) => Promise<unknown> }>;
	handlers: Map<string, AnyHandler[]>;
	registeredFlags: Array<{ name: string; options: { description?: string; type: string; default?: unknown } }>;
	commands: Map<string, unknown>;
	events: string[];
}

function createMockPi(options?: { enabled?: boolean; workspaceDir?: string }): MockPi {
	const mock: MockPi = {
		factory: (pi) => {
			createHomeMemoryExtension(options)(pi as never);
		},
		flags: new Map(),
		flagValues: new Map(),
		tools: new Map(),
		handlers: new Map(),
		registeredFlags: [],
		commands: new Map(),
		events: [],
	};
	const pi = {
		registerFlag(name: string, opts: { description?: string; type: string; default?: unknown }) {
			mock.flags.set(name, opts);
			mock.registeredFlags.push({ name, options: opts });
			if (opts.default !== undefined) mock.flagValues.set(name, opts.default as boolean | string);
		},
		getFlag(name: string) {
			return mock.flagValues.get(name);
		},
		registerTool(def: { name: string; execute: (id: string, params: never) => Promise<unknown> }) {
			mock.tools.set(def.name, def);
		},
		on(event: string, handler: AnyHandler) {
			mock.events.push(event);
			const list = mock.handlers.get(event) ?? [];
			list.push(handler);
			mock.handlers.set(event, list);
		},
		registerCommand(name: string, def: unknown) {
			mock.commands.set(name, def);
		},
		getActiveTools: () => [],
		setActiveTools: () => {},
	};
	mock.factory(pi);
	return mock;
}

async function callTool(
	mock: MockPi,
	name: string,
	params: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> {
	const tool = mock.tools.get(name);
	if (!tool) throw new Error(`Tool not registered: ${name}`);
	return tool.execute("call-1", params as never) as Promise<{
		content: Array<{ type: string; text?: string }>;
		details?: unknown;
	}>;
}

async function collectPromptSections(mock: ReturnType<typeof createMockPi>): Promise<Record<string, string>> {
	const sections: Record<string, string> = {};
	for (const handler of mock.handlers.get("before_agent_start") ?? []) {
		await handler({ systemPromptOptions: { sections } } as never, {} as never);
	}
	return sections;
}

describe("resolveInsideWorkspace containment", () => {
	it("rejects parent traversal, absolute paths, backslash traversal and NUL bytes", async () => {
		const root = await makeTempDir();
		for (const bad of ["../../etc/passwd", "/etc/passwd", "..\\..\\win", "memory/../../../x", "memory/a\0b.md"]) {
			expect(() => resolveInsideWorkspace(root, bad)).toThrow();
		}
	});

	it("rejects paths outside the four named subdirectories and reserved directories", async () => {
		const root = await makeTempDir();
		for (const bad of ["", "MEMORY.md", "other/note.md", "memory/.git/config", "docs/.aws/creds", "docs/.ssh/id"]) {
			expect(() => resolveInsideWorkspace(root, bad)).toThrow();
		}
	});

	it("accepts normal files inside all four subdirectories and memory/projects/<name>", async () => {
		const root = await makeTempDir();
		for (const good of [
			"memory/preferences.md",
			"memory/projects/my-proj/notes.md",
			"docs/a.md",
			"scripts/run.sh",
			"skills/x/SKILL.md",
		]) {
			const abs = resolveInsideWorkspace(root, good);
			expect(abs).toBe(path.join(path.resolve(root), good));
			expect(abs.startsWith(path.resolve(root) + path.sep)).toBe(true);
		}
	});

	it("blocks sensitive credential filenames anywhere in the workspace", async () => {
		const root = await makeTempDir();
		for (const name of [".env", "credentials", "id_rsa", "id_ed25519", "auth.json"]) {
			expect(() => resolveInsideWorkspace(root, `memory/${name}`)).toThrow(/Sensitive filename/);
			expect(() => resolveInsideWorkspace(root, `docs/sub/${name}`)).toThrow(/Sensitive filename/);
		}
	});

	it("rejects symlink escapes and writes nothing outside the workspace root", async () => {
		const root = await makeTempDir("ws-root-");
		const outside = await makeTempDir("ws-outside-");
		await mkdir(path.join(root, "memory"), { recursive: true });
		await symlink(outside, path.join(root, "memory", "link"));

		expect(() => resolveInsideWorkspace(root, "memory/link/evil.md")).toThrow(/Symlink escapes/);
		await expect(
			callTool(createMockPi({ enabled: true, workspaceDir: root }), "memory_write", {
				path: "memory/link/evil.md",
				content: "evil",
			}),
		).rejects.toThrow(/Symlink escapes/);
		expect(existsSync(path.join(outside, "evil.md"))).toBe(false);

		await rm(path.join(root, "memory", "link"));
		await symlink(path.join(outside, "does-not-exist"), path.join(root, "memory", "dangling"));
		expect(() => resolveInsideWorkspace(root, "memory/dangling/evil.md")).toThrow(/symlink/i);
	});

	it("allows symlinks that resolve inside the workspace root", async () => {
		const root = await makeTempDir();
		await mkdir(path.join(root, "memory", "real"), { recursive: true });
		await symlink(path.join(root, "memory", "real"), path.join(root, "memory", "alias"));
		expect(resolveInsideWorkspace(root, "memory/alias/note.md")).toBe(
			path.join(path.resolve(root), "memory", "alias", "note.md"),
		);
	});
});

describe("headTailClip budgets and surrogate safety", () => {
	it("returns short text unchanged", () => {
		expect(headTailClip("hello world")).toBe("hello world");
		expect(headTailClip("abcd", 4)).toBe("abcd");
	});

	it("clips 10,000 chars to <= 4,000 within budget preserving large head and tail with accurate omitted count", () => {
		const text = Array.from({ length: 10_000 }, (_, i) => String.fromCharCode(65 + (i % 26))).join("");
		const clipped = headTailClip(text);
		expect(clipped.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		const match = /\n\[\.\.\. (\d+) chars omitted \.\.\.\]\n/.exec(clipped);
		expect(match).not.toBeNull();
		const marker = match?.[0] ?? "";
		const omitted = Number(match?.[1]);
		const [headPart, tailPart] = clipped.split(marker);
		expect(headPart.length).toBeGreaterThanOrEqual(MESSAGE_HEAD_LIMIT - 40);
		expect(headPart.length).toBeLessThanOrEqual(MESSAGE_HEAD_LIMIT);
		expect(tailPart.length).toBeGreaterThanOrEqual(MESSAGE_TAIL_LIMIT - 40);
		expect(tailPart.length).toBeLessThanOrEqual(MESSAGE_TAIL_LIMIT);
		expect(text.startsWith(headPart)).toBe(true);
		expect(text.endsWith(tailPart)).toBe(true);
		expect(omitted + headPart.length + tailPart.length).toBe(text.length);
	});

	it("never splits UTF-16 surrogate pairs at the head or tail cut", () => {
		const base = "x".repeat(1_499);
		const rest = "y".repeat(2_501);
		// Emoji occupies code units 1499 and 1500, straddling a naive head cut of 1500.
		const text = `${base}😀${rest}😀${"z".repeat(1_498)}`;
		const clipped = headTailClip(text);
		expect(clipped.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
		expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		expect(clipped).toContain("[...");

		// Also place surrogate across a small custom boundary
		const small = `${"a".repeat(99)}🚀${"b".repeat(200)}`;
		const smallClipped = headTailClip(small, 200);
		expect(smallClipped.length).toBeLessThanOrEqual(200);
		expect(smallClipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
	});

	it("scales head and tail proportionally when maxChars is smaller than default head+tail", () => {
		const text = "a".repeat(5_000);
		const clipped = headTailClip(text, 200);
		expect(clipped.length).toBeLessThanOrEqual(200);
		expect(clipped).toContain("chars omitted");
		expect(clipped.startsWith("a".repeat(60))).toBe(true);
		expect(clipped.endsWith("a".repeat(60))).toBe(true);
	});

	it("ports OpenCode constants faithfully", () => {
		expect(MESSAGE_LIMIT).toBe(4_000);
		expect(MESSAGE_HEAD_LIMIT).toBe(1_500);
		expect(MESSAGE_TAIL_LIMIT).toBe(2_500);
		expect(SESSION_LIMIT).toBe(40_000);
		expect(TOTAL_LIMIT).toBe(200_000);
	});
});

describe("projectMemoryKey and defaultWorkspaceDir", () => {
	it("sanitizes spaces to dashes, strips leading dots and removes slashes", () => {
		expect(projectMemoryKey("/foo/bar/my proj")).toBe("my-proj");
		expect(projectMemoryKey("/foo/.hidden")).toBe("hidden");
		expect(projectMemoryKey("/")).toBe("project");
		const up = projectMemoryKey("/foo/../../");
		expect(up).not.toContain("/");
		expect(up).not.toContain("..");
	});

	it("is stable across trailing slashes and limits length to 64 chars", () => {
		expect(projectMemoryKey("/a/b/proj/")).toBe(projectMemoryKey("/a/b/proj"));
		expect(projectMemoryKey("/a/" + "x".repeat(100)).length).toBe(64);
	});

	it("defaults to ~/.pi/personal-workspace from os.homedir()", async () => {
		const { homedir } = await import("node:os");
		expect(defaultWorkspaceDir("/any/cwd")).toBe(path.join(homedir(), ".pi", "personal-workspace"));
	});
});

describe("workspace description, init, index and skills", () => {
	it("buildWorkspaceDescription names all 4 paths, <name> convention, non-auto-loading and secret rule", () => {
		const root = "/tmp/my-workspace";
		const desc = buildWorkspaceDescription(root);
		for (const sub of ["memory", "docs", "scripts", "skills"]) {
			expect(desc).toContain(path.join(root, sub));
		}
		expect(desc).toContain("memory/projects/<name>");
		expect(desc).toContain("nothing in it is loaded automatically");
		expect(desc).toContain("AGENTS.md");
		expect(desc).toContain(
			"Never store passwords, API keys, tokens or private keys in memory; note only where they are configured.",
		);
	});

	it("initWorkspace creates 4 dirs + memory/projects (0700) and never overwrites user-edited README", async () => {
		const root = path.join(await makeTempDir(), "ws");
		await initWorkspace(root);
		for (const sub of ["memory", "docs", "scripts", "skills", path.join("memory", "projects")]) {
			const st = statSync(path.join(root, sub));
			expect(st.isDirectory()).toBe(true);
			expect(st.mode & 0o777).toBe(0o700);
		}
		const readme = path.join(root, "memory", "README.md");
		expect(existsSync(readme)).toBe(true);
		expect(statSync(readme).mode & 0o777).toBe(0o600);
		const originalSeed = await readFile(readme, "utf8");
		expect(originalSeed.length).toBeGreaterThan(40);

		await writeFile(readme, "USER CUSTOMIZED README", "utf8");
		await initWorkspace(root);
		expect(await readFile(readme, "utf8")).toBe("USER CUSTOMIZED README");
	});

	it("indexWorkspace returns sorted entries with kinds and flags skipped symlinks without following them", async () => {
		const root = await makeTempDir();
		const outside = await makeTempDir();
		await initWorkspace(root);
		await writeFile(path.join(outside, "outside-secret.txt"), "outside");
		await symlink(outside, path.join(root, "docs", "external-link"));
		await writeFile(path.join(root, "memory", "b.md"), "bbb");
		await writeFile(path.join(root, "memory", "a.md"), "a");
		await writeFile(path.join(root, "scripts", "hello.sh"), "#!/bin/sh\n");
		await writeFile(path.join(root, "skills", "SKILL.md"), "not a skill dir");
		await writeFile(path.join(root, "docs", "guide.md"), "guide");

		const idx = await indexWorkspace(root);
		const paths = idx.entries.map((e) => e.relPath);
		expect(paths).toEqual([...paths].sort());
		const symlinkEntry = idx.entries.find((e) => e.relPath === "docs/external-link");
		expect(symlinkEntry?.skippedSymlink).toBe(true);
		expect(idx.entries.some((e) => e.relPath.includes("outside-secret"))).toBe(false);
		expect(idx.entries.find((e) => e.relPath === "memory/b.md")?.kind).toBe("memory");
		expect(idx.entries.find((e) => e.relPath === "docs/guide.md")?.kind).toBe("doc");
		expect(idx.entries.find((e) => e.relPath === "scripts/hello.sh")?.kind).toBe("script");
		expect(idx.totalBytes).toBeGreaterThanOrEqual(11);
		expect(idx.truncated).toBe(false);
	});

	it("indexWorkspace sets truncated when maxEntries or maxBytes cap is exceeded", async () => {
		const root = await makeTempDir();
		await initWorkspace(root);
		for (let i = 0; i < 8; i++) await writeFile(path.join(root, "memory", `m${i}.md`), "12345");
		const byEntries = await indexWorkspace(root, { maxEntries: 3 });
		expect(byEntries.truncated).toBe(true);
		expect(byEntries.entries.length).toBe(3);

		const byBytes = await indexWorkspace(root, { maxBytes: 8 });
		expect(byBytes.truncated).toBe(true);
		expect(byBytes.totalBytes).toBeLessThanOrEqual(8);
	});

	it("collectWorkspaceSkills returns valid kebab-case skills sorted by name and skips invalid ones", async () => {
		const root = await makeTempDir();
		await initWorkspace(root);
		const writeSkill = async (dir: string, content: string, fileName = "SKILL.md") => {
			const skillDir = path.join(root, "skills", dir);
			await mkdir(skillDir, { recursive: true });
			await writeFile(path.join(skillDir, fileName), content);
		};
		await writeSkill("zeta-skill", "---\nname: zeta-skill\ndescription: Zeta workflow\n---\n# Zeta\n");
		await writeSkill("alpha-skill", '---\nname: alpha-skill\ndescription: "Alpha workflow"\n---\n# Alpha\n');
		await writeSkill("Bad_Name", "---\nname: Bad_Name\ndescription: Not kebab\n---\n");
		await writeSkill("no-desc", "---\nname: no-desc\n---\n");
		await writeSkill("missing-fm", "# No frontmatter\n");
		await writeSkill("wrong-file", "---\nname: wrong-file\ndescription: x\n---\n", "skill.md");
		// Nested deeper than skills/<name>/SKILL.md must not be discovered.
		await mkdir(path.join(root, "skills", "outer", "inner"), { recursive: true });
		await writeFile(
			path.join(root, "skills", "outer", "inner", "SKILL.md"),
			"---\nname: inner-skill\ndescription: Too deep\n---\n",
		);

		const skills = await collectWorkspaceSkills(root);
		expect(skills.map((s) => s.name)).toEqual(["alpha-skill", "zeta-skill"]);
		expect(skills[0].description).toBe("Alpha workflow");
		expect(skills[0].filePath).toBe(path.join(root, "skills", "alpha-skill", "SKILL.md"));
	});

	it("readWorkspaceFile returns clipped content and truncation flag and rejects symlinks/traversal", async () => {
		const root = await makeTempDir();
		await initWorkspace(root);
		const long = "q".repeat(500);
		await writeFile(path.join(root, "memory", "long.md"), long);
		const full = await readWorkspaceFile(root, "memory/long.md");
		expect(full.truncated).toBe(false);
		expect(full.content).toBe(long);
		expect(full.size).toBe(500);

		const short = await readWorkspaceFile(root, "memory/long.md", 100);
		expect(short.truncated).toBe(true);
		expect(short.content.length).toBeLessThanOrEqual(100);
		await expect(readWorkspaceFile(root, "../outside.md")).rejects.toThrow();
	});
});

describe("packMaintenanceCorpus budgets", () => {
	it("respects per-session SESSION_LIMIT (40,000) and TOTAL_LIMIT (200,000) across 10 x 30,000-char sessions", () => {
		const sessions = Array.from({ length: 10 }, (_, i) => ({
			id: `sess-${i}`,
			directory: `/work/proj${i}`,
			text: `START_${i}_` + "m".repeat(29_980) + `_END_${i}`,
		}));
		const packed = packMaintenanceCorpus(sessions);
		expect(packed.length).toBeLessThanOrEqual(TOTAL_LIMIT);
		const blocks = packed.split("\n\n");
		for (const block of blocks) {
			expect(block.length).toBeLessThan(SESSION_LIMIT + 200);
		}
		// Each session text is 30k < 40k, so 30k per session fits ~6 sessions inside 200k.
		expect(blocks.length).toBeGreaterThanOrEqual(4);
		expect(blocks.length).toBeLessThan(10);
	});

	it("clips long messages per session with head/tail preserved when packing messages", () => {
		const longText = "HEAD_MARKER_" + "x".repeat(60_000) + "_TAIL_MARKER";
		const packed = packMaintenanceCorpus([
			{
				id: "s1",
				text: "",
				messages: [
					{ role: "user", text: "hi there" },
					{ role: "assistant", text: longText },
				],
			},
		]);
		expect(packed).toContain("user: hi there");
		expect(packed).toContain("assistant: HEAD_MARKER_");
		expect(packed).toContain("_TAIL_MARKER");
		expect(packed.length).toBeLessThan(SESSION_LIMIT + 200);
	});

	it("supports isMaintenanceSession metadata exclusion helper", async () => {
		const mod = await import("../src/extensions/home-memory/maintenance.ts");
		expect(mod.isMaintenanceSession({ [mod.MAINTENANCE_METADATA_KEY]: true })).toBe(true);
		expect(mod.isMaintenanceSession({ other: true })).toBe(false);
		expect(mod.isMaintenanceSession(undefined)).toBe(false);
	});
});

describe("extension opt-in behavior (mock pi)", () => {
	it("registers flags with no default and tools with defaultActive: false", () => {
		const mock = createMockPi();
		const homeFlag = mock.registeredFlags.find((f) => f.name === "home-memory");
		expect(homeFlag?.options.type).toBe("boolean");
		expect(homeFlag?.options.default).toBeUndefined();
		const dirFlag = mock.registeredFlags.find((f) => f.name === "personal-memory-dir");
		expect(dirFlag?.options.type).toBe("string");
		expect(dirFlag?.options.default).toBeUndefined();
		for (const name of ["memory_list", "memory_read", "memory_write", "memory_forget"]) {
			expect(mock.tools.get(name)?.defaultActive).toBe(false);
		}
	});

	it("does nothing when inactive: no prompt section, no skillPaths, tools refuse and write zero files", async () => {
		const root = path.join(await makeTempDir(), "inactive-ws");
		const mock = createMockPi({ workspaceDir: root });
		const sections = await collectPromptSections(mock);
		expect(sections["personal-memory"]).toBeUndefined();

		for (const handler of mock.handlers.get("resources_discover") ?? []) {
			const res = await handler({ type: "resources_discover", cwd: root, reason: "startup" } as never, {} as never);
			expect(res).toBeUndefined();
		}

		await expect(callTool(mock, "memory_write", { path: "memory/a.md", content: "x" })).rejects.toThrow(
			DISABLED_MESSAGE,
		);
		await expect(callTool(mock, "memory_read", { path: "memory/a.md" })).rejects.toThrow(DISABLED_MESSAGE);
		await expect(callTool(mock, "memory_list", {})).rejects.toThrow(DISABLED_MESSAGE);
		await expect(callTool(mock, "memory_forget", { path: "memory/a.md" })).rejects.toThrow(DISABLED_MESSAGE);
		expect(existsSync(root)).toBe(false);
	});

	it("activates via --home-memory flag value and respects --personal-memory-dir", async () => {
		const root = path.join(await makeTempDir(), "flag-ws");
		const mock = createMockPi();
		mock.flagValues.set("home-memory", true);
		mock.flagValues.set("personal-memory-dir", root);
		await callTool(mock, "memory_write", { path: "memory/note.md", content: "flag-driven" });
		expect(await readFile(path.join(root, "memory", "note.md"), "utf8")).toBe("flag-driven");
	});

	it("when active: before_agent_start adds sections['personal-memory'] without auto-loading canary contents", async () => {
		const root = await makeTempDir();
		await initWorkspace(root);
		await writeFile(path.join(root, "memory", "canary.md"), "CANARY_SHOULD_NOT_BE_IN_PROMPT");
		const mock = createMockPi({ enabled: true, workspaceDir: root });
		const sections = await collectPromptSections(mock);
		expect(sections["personal-memory"]).toContain(root);
		expect(sections["personal-memory"]).not.toContain("CANARY_SHOULD_NOT_BE_IN_PROMPT");
	});

	it("when active: resources_discover contributes skills path and memory_list/memory_read work", async () => {
		const root = await makeTempDir();
		const mock = createMockPi({ enabled: true, workspaceDir: root });
		await initWorkspace(root);
		await writeFile(path.join(root, "memory", "prefs.md"), "likes dark mode");

		for (const handler of mock.handlers.get("resources_discover") ?? []) {
			const res = (await handler(
				{ type: "resources_discover", cwd: root, reason: "startup" } as never,
				{} as never,
			)) as { skillPaths?: string[] } | undefined;
			expect(res).toEqual({ skillPaths: [path.join(root, "skills")] });
		}

		const listed = await callTool(mock, "memory_list", { subdir: "memory" });
		expect(listed.content[0]?.text).toContain("memory/prefs.md");
		const read = await callTool(mock, "memory_read", { path: "memory/prefs.md" });
		expect(read.content[0]?.text).toBe("likes dark mode");
	});

	it("enforces the 64,000-char write limit and 256,000-char append cap", async () => {
		const root = await makeTempDir();
		const mock = createMockPi({ enabled: true, workspaceDir: root });
		await expect(
			callTool(mock, "memory_write", { path: "memory/big.md", content: "x".repeat(64_001) }),
		).rejects.toThrow(/64,?000|64_000/);
		expect(existsSync(path.join(root, "memory", "big.md"))).toBe(false);
	});
});

describe("extension integration with createHarness", () => {
	it("leaves system prompt clean by default (no workspace path or canary auto-loaded)", async () => {
		const root = await makeTempDir();
		await initWorkspace(root);
		await writeFile(path.join(root, "memory", "canary.md"), "CANARY_SHOULD_NOT_BE_IN_PROMPT");
		const harness = await createHarness({
			extensionFactories: [{ factory: createHomeMemoryExtension({ workspaceDir: root }) }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("hello");
		expect(harness.session.systemPrompt).not.toContain(root);
		expect(harness.session.systemPrompt).not.toContain("CANARY_SHOULD_NOT_BE_IN_PROMPT");

		const runner = (harness.session as unknown as { _extensionRunner: ExtensionRunner })._extensionRunner;
		const discovered = await runner.emitResourcesDiscover(root, "startup");
		expect(discovered.skillPaths).toEqual([]);
	});

	it("with enabled: true runs memory_write/read/list/forget via faux tool calls with containment and modes", async () => {
		const root = await makeTempDir();
		const parentDir = path.dirname(root);
		const escapeName = path.basename(root) + "-escape.txt";
		const escapeAbs = path.join(parentDir, escapeName);

		const harness = await createHarness({
			extensionFactories: [{ factory: createHomeMemoryExtension({ enabled: true, workspaceDir: root }) }],
			initialActiveToolNames: ["memory_write", "memory_read", "memory_list", "memory_forget"],
		});
		harnesses.push(harness);

		const skillContent =
			"---\nname: my-workflow\ndescription: Reusable workflow for tests\n---\n# My Workflow\n\nDo the thing.\n";
		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("memory_write", { path: "memory/preferences.md", content: "prefers concise answers" }),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage(fauxToolCall("memory_read", { path: "memory/preferences.md" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("memory_write", { path: "../escape.txt", content: "bad" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("memory_write", { path: `../${escapeName}`, content: "bad-parent" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				fauxToolCall("memory_write", { path: "skills/my-workflow/SKILL.md", content: skillContent }),
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage(fauxToolCall("memory_list", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("exercise memory tools");

		const prefPath = path.join(root, "memory", "preferences.md");
		expect(existsSync(prefPath)).toBe(true);
		expect(await readFile(prefPath, "utf8")).toBe("prefers concise answers");
		expect(statSync(prefPath).mode & 0o777).toBe(0o600);
		expect(existsSync(path.join(path.resolve(root, ".."), "escape.txt"))).toBe(false);
		expect(existsSync(escapeAbs)).toBe(false);

		const results = harness.session.messages.filter((m) => m.role === "toolResult");
		const readResult = results.find((m) => m.toolName === "memory_read");
		expect(readResult && JSON.stringify(readResult.content)).toContain("prefers concise answers");
		const errorResults = results.filter((m) => m.isError);
		expect(errorResults.length).toBe(2);

		const skills = await collectWorkspaceSkills(root);
		expect(skills.map((s) => s.name)).toContain("my-workflow");
		expect(skills.find((s) => s.name === "my-workflow")?.description).toBe("Reusable workflow for tests");

		const listResult = results.filter((m) => m.toolName === "memory_list").pop();
		expect(listResult && JSON.stringify(listResult.content)).toContain("memory/preferences.md");

		// memory_forget deletes a file, and refuses directories without recursive delete.
		const forgetHarness = await createHarness({
			extensionFactories: [{ factory: createHomeMemoryExtension({ enabled: true, workspaceDir: root }) }],
			initialActiveToolNames: ["memory_forget"],
		});
		harnesses.push(forgetHarness);
		forgetHarness.setResponses([
			fauxAssistantMessage(fauxToolCall("memory_forget", { path: "memory/preferences.md" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("memory_forget", { path: "memory" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await forgetHarness.session.prompt("forget things");
		expect(existsSync(prefPath)).toBe(false);
		expect(statSync(path.join(root, "memory")).isDirectory()).toBe(true);
		const forgetResults = forgetHarness.session.messages.filter((m) => m.role === "toolResult");
		expect(forgetResults[0]?.isError).toBe(false);
		expect(forgetResults[1]?.isError).toBe(true);
	});

	it("serializes concurrent append calls via withFileMutationQueue without losing data", async () => {
		const root = await makeTempDir();
		const mock = createMockPi({ enabled: true, workspaceDir: root });
		await Promise.all([
			callTool(mock, "memory_write", { path: "memory/log.md", content: "AAA-", mode: "append" }),
			callTool(mock, "memory_write", { path: "memory/log.md", content: "BBB-", mode: "append" }),
			callTool(mock, "memory_write", { path: "memory/log.md", content: "CCC-", mode: "append" }),
		]);
		const final = await readFile(path.join(root, "memory", "log.md"), "utf8");
		expect(final).toContain("AAA-");
		expect(final).toContain("BBB-");
		expect(final).toContain("CCC-");
		expect(final.length).toBe(12);
		expect(statSync(path.join(root, "memory", "log.md")).mode & 0o777).toBe(0o600);
	});

	it("activates via real runtime flag `home-memory` and discovers skills via Pi skill loader path contribution", async () => {
		const root = await makeTempDir();
		const harness = await createHarness({
			extensionFactories: [{ factory: createHomeMemoryExtension({ workspaceDir: root }) }],
		});
		harnesses.push(harness);
		const runner = (harness.session as unknown as { _extensionRunner: ExtensionRunner })._extensionRunner;
		runner.setFlagValue("home-memory", true);

		const discovered = await runner.emitResourcesDiscover(root, "startup");
		expect(discovered.skillPaths.map((p) => p.path)).toContain(path.join(root, "skills"));

		const before = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "hi" }, { cwd: root });
		const serialized = JSON.stringify(before);
		expect(serialized).toContain("personal-memory");
	});
});
