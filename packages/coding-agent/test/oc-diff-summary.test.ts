import { describe, expect, it, vi } from "vitest";
import {
	createDiffSummaryExtension,
	type DiffFile,
	formatDiffSummary,
	parseUnifiedDiff,
	summarizeDiff,
} from "../src/extensions/diff-summary/index.ts";

function gitBlock(oldPath: string, newPath: string, body: string): string {
	return `diff --git a/${oldPath} b/${newPath}\n--- a/${oldPath}\n+++ b/${newPath}\n${body}\n`;
}

function hunk(oldSpec: string, newSpec: string, lines: string[], section = "fn"): string {
	return `@@ -${oldSpec} +${newSpec} @@ ${section}\n${lines.join("\n")}`;
}

const MULTI_DIFF = [
	gitBlock(
		"src/a.ts",
		"src/a.ts",
		[hunk("1,3", "1,4", [" keep", "-old line", "+new line", "+second line", " tail"])].join("\n"),
	),
	gitBlock("src/b.ts", "src/b.ts", [hunk("5,7", "5,5", [" ctx", "-removed", "-also removed"])].join("\n")),
].join("\n");

const RENAME_DIFF = [
	"diff --git a/old/name.ts b/new/name.ts",
	"similarity index 92%",
	"rename from old/name.ts",
	"rename to new/name.ts",
	"index 1234567..89abcde 100644",
	"--- a/old/name.ts",
	"+++ b/new/name.ts",
	hunk("1,2", "1,2", ["-const x = 1;", "+const x = 2;", " export { x };"]),
	"",
].join("\n");

const BINARY_DIFF = [
	"diff --git a/assets/logo.png b/assets/logo.png",
	"new file mode 100644",
	"Binary files /dev/null and b/assets/logo.png differ",
	"",
].join("\n");

const NEW_FILE_DIFF = [
	"diff --git a/src/new.ts b/src/new.ts",
	"new file mode 100644",
	"index 0000000..1111111",
	"--- /dev/null",
	"+++ b/src/new.ts",
	hunk("0,0", "1,3", ["+export const one = 1;", "+export const two = 2;", "+export const three = 3;"]),
	"",
].join("\n");

const DELETED_FILE_DIFF = [
	"diff --git a/src/gone.ts b/src/gone.ts",
	"deleted file mode 100644",
	"index 1111111..0000000",
	"--- a/src/gone.ts",
	"+++ /dev/null",
	hunk("1,2", "0,0", ["-export const gone = true;", "-console.log(gone);"]),
	"",
].join("\n");

function file(overrides: Partial<DiffFile> = {}): DiffFile {
	return {
		path: "src/plain.ts",
		oldPath: "src/plain.ts",
		newPath: "src/plain.ts",
		additions: 0,
		deletions: 0,
		hunks: [],
		binary: false,
		isNew: false,
		isDeleted: false,
		isRenamed: false,
		...overrides,
	};
}

function makeMockPi() {
	const tools: any[] = [];
	const commands = new Map<string, any>();
	const flags: Record<string, unknown> = {};
	const handlers: Record<string, unknown> = {};
	const pi = {
		registerFlag: vi.fn((name: string, opts: unknown) => {
			flags[name] = opts;
		}),
		registerTool: vi.fn((tool: any) => tools.push(tool)),
		registerCommand: vi.fn((name: string, opts: any) => commands.set(name, opts)),
		on: vi.fn((event: string, fn: unknown) => {
			handlers[event] = fn;
		}),
		exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0, killed: false, truncated: false })),
	};
	return { pi, tools, commands, flags, handlers };
}

describe("parseUnifiedDiff", () => {
	it("parses multi-file diffs with per-file additions, deletions, and hunks", () => {
		const files = parseUnifiedDiff(MULTI_DIFF);
		expect(files).toHaveLength(2);
		expect(files[0]).toMatchObject({ path: "src/a.ts", additions: 2, deletions: 1 });
		expect(files[1]).toMatchObject({ path: "src/b.ts", additions: 0, deletions: 2 });
		expect(files[0]?.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, section: "fn" });
	});
	it("parses hunk header without line count or trailing context", () => {
		const diff = gitBlock("x.ts", "x.ts", "@@ -1 +1 @@\n-a\n+b\n").trimEnd();
		const files = parseUnifiedDiff(diff);
		expect(files[0]?.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 });
	});
	it("handles CRLF line endings", () => {
		const files = parseUnifiedDiff(MULTI_DIFF.replace(/\n/g, "\r\n"));
		expect(files).toHaveLength(2);
		expect(files[0]?.additions).toBe(2);
	});
	it("detects renames via rename from/to metadata", () => {
		const files = parseUnifiedDiff(RENAME_DIFF);
		expect(files).toHaveLength(1);
		expect(files[0]).toMatchObject({
			oldPath: "old/name.ts",
			newPath: "new/name.ts",
			path: "new/name.ts",
			isRenamed: true,
			additions: 1,
			deletions: 1,
		});
	});
	it("detects pure header-only renames with zero hunks", () => {
		const diff = "diff --git a/a.txt b/b.txt\nsimilarity index 100%\nrename from a.txt\nrename to b.txt\n";
		const files = parseUnifiedDiff(diff);
		expect(files[0]).toMatchObject({ path: "b.txt", oldPath: "a.txt", isRenamed: true, additions: 0, deletions: 0 });
	});
	it("detects binary files", () => {
		const files = parseUnifiedDiff(BINARY_DIFF);
		expect(files[0]).toMatchObject({ binary: true, isNew: true, path: "assets/logo.png" });
	});
	it("detects binary patches with GIT binary patch marker", () => {
		const diff = "diff --git a/img.png b/img.png\nindex 1..2\nGIT binary patch\nliteral 1234\n";
		expect(parseUnifiedDiff(diff)[0]?.binary).toBe(true);
	});
	it("detects new files and new file modes", () => {
		const files = parseUnifiedDiff(NEW_FILE_DIFF);
		expect(files[0]).toMatchObject({
			path: "src/new.ts",
			isNew: true,
			isDeleted: false,
			additions: 3,
			deletions: 0,
			newMode: "100644",
		});
	});
	it("detects deleted files and deleted file modes", () => {
		const files = parseUnifiedDiff(DELETED_FILE_DIFF);
		expect(files[0]).toMatchObject({
			path: "src/gone.ts",
			isDeleted: true,
			isNew: false,
			additions: 0,
			deletions: 2,
			oldMode: "100644",
		});
	});
	it("records old and new modes for mode-only changes", () => {
		const diff = "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n";
		expect(parseUnifiedDiff(diff)[0]).toMatchObject({ oldMode: "100644", newMode: "100755" });
	});
	it("ignores malformed hunk headers and garbage lines without throwing", () => {
		const garbage = "random noise\n@@ not a hunk @@\n+outside hunk\n-orphan\n\\ No newline at end of file\n";
		const files = parseUnifiedDiff(`${garbage}\n${NEW_FILE_DIFF}`);
		expect(files).toHaveLength(1);
		expect(files[0]?.additions).toBe(3);
	});
	it("handles malformed diff --git line and unparsable hunks safely", () => {
		const diff = "diff --git broken-line\n@@ broken\n--- not-a-header\n";
		const files = parseUnifiedDiff(diff);
		expect(files).toHaveLength(1);
		expect(files[0]?.hunks).toHaveLength(0);
	});
	it("returns empty array for empty or non-string input", () => {
		expect(parseUnifiedDiff("")).toEqual([]);
		expect(parseUnifiedDiff(undefined as unknown as string)).toEqual([]);
	});
	it("supports bare ---/+++ headers without diff --git prefix", () => {
		const diff = "--- a/src/bare.ts\n+++ b/src/bare.ts\n@@ -1 +1 @@\n-old\n+new\n";
		expect(parseUnifiedDiff(diff)[0]).toMatchObject({ path: "src/bare.ts", additions: 1, deletions: 1 });
	});
	it("unquotes quoted git paths containing spaces", () => {
		const diff =
			'diff --git "a/dir with space/f.ts" "b/dir with space/f.ts"\n--- a/dir with space/f.ts\n+++ b/dir with space/f.ts\n@@ -1 +1 @@\n-a\n+b\n';
		expect(parseUnifiedDiff(diff)[0]?.path).toBe("dir with space/f.ts");
	});
});

describe("summarizeDiff and formatDiffSummary", () => {
	it("computes totals and largest files sorted by changed lines", () => {
		const summary = summarizeDiff(parseUnifiedDiff(MULTI_DIFF));
		expect(summary).toMatchObject({ fileCount: 2, additions: 2, deletions: 3 });
		expect(summary.largestFiles.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
	});
	it("flags lockfiles with explainable reasons", () => {
		const summary = summarizeDiff([file({ path: "pnpm-lock.yaml", additions: 50 })]);
		expect(summary.riskScore).toBeGreaterThan(0);
		expect(summary.reasons.join(" ")).toContain("lockfiles");
	});
	it("flags database migrations", () => {
		const summary = summarizeDiff([file({ path: "db/migrations/001_init.sql" })]);
		expect(summary.riskScore).toBeGreaterThanOrEqual(20);
		expect(summary.reasons.join(" ")).toContain("migrations");
	});
	it("flags auth and crypto files", () => {
		for (const p of ["src/auth/login.ts", "lib/crypto/aes.ts"]) {
			const summary = summarizeDiff([file({ path: p })]);
			expect(summary.riskScore).toBeGreaterThanOrEqual(25);
			expect(summary.reasons.join(" ")).toMatch(/auth|security/);
		}
	});
	it("flags CI workflow files", () => {
		const summary = summarizeDiff([file({ path: ".github/workflows/ci.yml" })]);
		expect(summary.riskScore).toBeGreaterThanOrEqual(20);
		expect(summary.reasons.join(" ")).toContain("CI");
	});
	it("flags huge deletions strictly above 300 lines and not at exactly 300", () => {
		const exact = summarizeDiff([file({ path: "src/big.ts", deletions: 300 })]);
		const over = summarizeDiff([file({ path: "src/big.ts", deletions: 301 })]);
		expect(exact.reasons.join(" ")).not.toContain("Huge deletion");
		expect(over.reasons.join(" ")).toContain("Huge deletion");
		expect(over.riskScore).toBeGreaterThan(exact.riskScore);
	});
	it("caps riskScore at 100 and reports baseline reason when clean", () => {
		const risky = Array.from({ length: 20 }, (_, i) => file({ path: `migrations/m${i}.sql`, deletions: 500 }));
		const summary = summarizeDiff(risky);
		expect(summary.riskScore).toBeLessThanOrEqual(100);
		expect(summarizeDiff([file()]).reasons[0]).toContain("No high-risk");
	});
	it("formats a readable multi-section summary", () => {
		const text = formatDiffSummary(summarizeDiff(parseUnifiedDiff(NEW_FILE_DIFF)));
		expect(text).toContain("Files changed: 1");
		expect(text).toContain("Risk score:");
		expect(text).toContain("src/new.ts");
	});
});

describe("diff-summary extension", () => {
	it("registers inactive summarize_patch tool, flag, command, and session_before_unload hook", () => {
		const { pi, tools, commands, flags, handlers } = makeMockPi();
		createDiffSummaryExtension({ exec: vi.fn() as any })!(pi as any);
		expect(tools[0]).toMatchObject({ name: "summarize_patch", defaultActive: false });
		expect(flags["diff-summary"]).toEqual(expect.objectContaining({ type: "boolean" }));
		expect(commands.has("diff-summary")).toBe(true);
		expect(typeof handlers.session_before_unload).toBe("function");
	});
	it("summarize_patch tool summarizes provided patch text", async () => {
		const { pi, tools } = makeMockPi();
		createDiffSummaryExtension()(pi as any);
		const res = await tools[0].execute("call-1", { patch: NEW_FILE_DIFF });
		expect(res.content[0].text).toContain("src/new.ts");
		expect(res.details).toMatchObject({ fileCount: 1, additions: 3 });
	});
	it("/diff-summary command runs injected exec and notifies formatted summary", async () => {
		const exec = vi.fn(async () => ({ stdout: RENAME_DIFF, stderr: "", code: 0, killed: false, truncated: false }));
		const { pi, commands } = makeMockPi();
		createDiffSummaryExtension({ exec })!(pi as any);
		const notify = vi.fn();
		await commands.get("diff-summary").handler("--stat", { cwd: "/repo", ui: { notify } });
		expect(exec).toHaveBeenCalledWith("git", ["diff", "--no-color", "--stat"], { cwd: "/repo" });
		expect(notify.mock.calls[0]?.[0]).toContain("Renamed: 1");
	});
	it("/diff-summary command reports git failure via ui.notify", async () => {
		const exec = vi.fn(async () => ({
			stdout: "",
			stderr: "not a git repo",
			code: 128,
			killed: false,
			truncated: false,
		}));
		const { pi, commands } = makeMockPi();
		createDiffSummaryExtension({ exec })!(pi as any);
		const notify = vi.fn();
		await commands.get("diff-summary").handler("", { ui: { notify } });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("not a git repo"), "error");
	});
});
