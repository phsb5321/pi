import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExperienceLibrary, MAX_LESSONS, safeSlug } from "../src/extensions/harness2/library.ts";

const roots: string[] = [];

async function tempDir(prefix: string): Promise<string> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of roots.splice(0)) {
		await fsp.rm(dir, { recursive: true, force: true });
	}
});

const lessonInput = {
	cue: "Use focused tests",
	lesson: "Run vitest on the focused test file.",
	evidence: "observed failure",
	confidence: 0.9,
};

function validTree() {
	return {
		"AGENTS.md": "# Rules\nAlways test.\n",
		"RULES.md": "# Standing rules\nBe careful.\n",
	};
}

describe("ExperienceLibrary symlink containment", () => {
	it("refuses symlinked lessons dir pointing outside rootDir on addLesson", async () => {
		const base = await tempDir("lib-outside-");
		const root = path.join(base, "root");
		const outside = path.join(base, "outside");
		await fsp.mkdir(root, { recursive: true });
		await fsp.mkdir(outside, { recursive: true });
		await fsp.symlink(outside, path.join(root, "lessons"), "dir");
		const lib = new ExperienceLibrary({ rootDir: root });
		await expect(lib.addLesson(lessonInput)).rejects.toThrow(/symlink|outside experience library/i);
		expect(await fsp.readdir(outside)).toEqual([]);
	});

	it("refuses symlinked entries dir on addTree so outside entries stay untouched", async () => {
		const base = await tempDir("lib-entries-");
		const root = path.join(base, "root");
		const outside = path.join(base, "outside-entries");
		await fsp.mkdir(root, { recursive: true });
		await fsp.mkdir(path.join(outside, safeSlug("task-1"), "tree"), { recursive: true });
		const outsideTree = path.join(outside, safeSlug("task-1"), "tree", "AGENTS.md");
		await fsp.writeFile(outsideTree, "KEEP ME\n");
		await fsp.symlink(outside, path.join(root, "entries"), "dir");
		const lib = new ExperienceLibrary({ rootDir: root });
		await expect(lib.addTree("task-1", validTree())).rejects.toThrow(/symlink|outside experience library/i);
		expect(await fsp.readFile(outsideTree, "utf8")).toBe("KEEP ME\n");
	});

	it("refuses forget on symlinked entries dir without deleting outside task folders", async () => {
		const base = await tempDir("lib-forget-");
		const root = path.join(base, "root");
		const outside = path.join(base, "outside-forget");
		const outsideTask = path.join(outside, safeSlug("task-del"));
		await fsp.mkdir(outsideTask, { recursive: true });
		await fsp.writeFile(path.join(outsideTask, "meta.json"), JSON.stringify({ taskId: "task-del" }));
		await fsp.mkdir(root, { recursive: true });
		await fsp.symlink(outside, path.join(root, "entries"), "dir");
		const lib = new ExperienceLibrary({ rootDir: root });
		await expect(lib.forget(["task-del"])).rejects.toThrow(/symlink|outside experience library/i);
		expect(fs.existsSync(outsideTask)).toBe(true);
	});

	it("refuses entryDir symlink even when entries dir itself is real", async () => {
		const base = await tempDir("lib-entrylink-");
		const root = path.join(base, "root");
		const outside = path.join(base, "outside-entrydir");
		await fsp.mkdir(path.join(root, "entries"), { recursive: true });
		await fsp.mkdir(outside, { recursive: true });
		await fsp.writeFile(path.join(outside, "AGENTS.md"), "ORIGINAL");
		await fsp.symlink(outside, path.join(root, "entries", safeSlug("task-x")), "dir");
		const lib = new ExperienceLibrary({ rootDir: root });
		await expect(lib.addTree("task-x", validTree())).rejects.toThrow(/symlink|outside experience library/i);
		await expect(lib.forget(["task-x"])).rejects.toThrow(/symlink|outside experience library/i);
		expect(await fsp.readFile(path.join(outside, "AGENTS.md"), "utf8")).toBe("ORIGINAL");
	});

	it("listLessons throws rather than reading lessons through symlinked lessons dir", async () => {
		const base = await tempDir("lib-list-");
		const root = path.join(base, "root");
		const outside = path.join(base, "outside-lessons");
		await fsp.mkdir(root, { recursive: true });
		await fsp.mkdir(outside, { recursive: true });
		await fsp.writeFile(
			path.join(outside, "LESSON-secret.md"),
			"---\ncue: secret\nconfidence: 1\n---\noutside secret body\n",
		);
		await fsp.symlink(outside, path.join(root, "lessons"), "dir");
		const lib = new ExperienceLibrary({ rootDir: root });
		await expect(lib.listLessons()).rejects.toThrow(/symlink|outside experience library/i);
	});

	it("never overwrites or removes symlinked LESSON-*.md files or their outside targets", async () => {
		const root = await tempDir("lib-leaf-");
		const outside = path.join(root, "outside-target.md");
		await fsp.writeFile(outside, "DO NOT TOUCH\n");
		await fsp.mkdir(path.join(root, "lessons"), { recursive: true });
		const link = path.join(root, "lessons", "LESSON-linked.md");
		await fsp.symlink(outside, link);
		const lib = new ExperienceLibrary({ rootDir: root, maxLessons: 1 });
		expect(await lib.listLessons()).toEqual([]);
		await lib.addLesson(lessonInput);
		expect(await fsp.readFile(outside, "utf8")).toBe("DO NOT TOUCH\n");
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);

		// Also attempt eviction pressure beyond cap with another linked lesson
		await fsp.symlink(outside, path.join(root, "lessons", "LESSON-zz-linked.md"));
		await lib.addLesson({ ...lessonInput, cue: "Second distinct cue" });
		expect(await fsp.readFile(outside, "utf8")).toBe("DO NOT TOUCH\n");
	});

	it("works normally with realpath-resolved os.tmpdir rootDir for lessons and entries", async () => {
		const raw = await tempDir("lib-normal-");
		const root = path.join(fs.realpathSync(os.tmpdir()), path.basename(raw), "nested", "library");
		const lib = new ExperienceLibrary({ rootDir: root, maxLessons: MAX_LESSONS });
		const added = await lib.addLesson(lessonInput);
		expect(added.evicted).toEqual([]);
		expect((await lib.listLessons()).map((l) => l.cue)).toEqual(["Use focused tests"]);
		const treeResult = await lib.addTree("task-normal", validTree(), { summary: "ok" });
		expect(treeResult.validationErrors).toEqual([]);
		expect((await lib.listEntries())[0]?.taskId).toBe("task-normal");
		expect(await lib.getTree("task-normal")).toMatchObject({ "AGENTS.md": validTree()["AGENTS.md"] });
		await lib.forget(["task-normal"]);
		expect(await lib.listEntries()).toEqual([]);
		expect(fs.existsSync(path.join(root, "INDEX.md"))).toBe(true);
	});

	it("handles symlink loops inside lessons without stack overflow or hang", async () => {
		const root = await tempDir("lib-loop-");
		const lessons = path.join(root, "lessons");
		await fsp.mkdir(lessons, { recursive: true });
		await fsp.symlink(lessons, path.join(lessons, "self"), "dir");
		// Make lessons itself a symlink loop
		const loopRoot = await tempDir("lib-loop2-");
		await fsp.symlink(path.join(loopRoot, "lessons"), path.join(loopRoot, "lessons"), "dir");
		const libLoop = new ExperienceLibrary({ rootDir: loopRoot });
		await expect(libLoop.listLessons()).rejects.toThrow();
		await expect(libLoop.addLesson(lessonInput)).rejects.toThrow();

		// A non-symlink self-loop entry dir must not break normal lessons operations
		const lib = new ExperienceLibrary({ rootDir: root });
		await lib.addLesson(lessonInput);
		expect((await lib.listLessons()).length).toBe(1);
	});

	it("refuses symlinked lessons dir even when it points inside rootDir", async () => {
		const root = await tempDir("lib-inside-link-");
		const actual = path.join(root, "actual-lessons");
		await fsp.mkdir(actual, { recursive: true });
		await fsp.symlink(actual, path.join(root, "lessons"), "dir");
		const lib = new ExperienceLibrary({ rootDir: root });
		await expect(lib.listLessons()).rejects.toThrow(/symlink/i);
		await expect(lib.addLesson(lessonInput)).rejects.toThrow(/symlink/i);
	});
});
