/**
 * The `patch` extension: the `*** Begin Patch` … `*** End Patch` envelope ported from OpenCode.
 * Parser and matcher are tested as pure functions; the filesystem cases run in a temp directory,
 * and the session cases drive the tool through the agent loop with the faux provider.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyUpdateChunks } from "../src/extensions/patch/apply.ts";
import { createPatchExtension } from "../src/extensions/patch/index.ts";
import { parsePatch, type UpdateFileChunk } from "../src/extensions/patch/parser.ts";
import type { PatchToolDetails } from "../src/extensions/patch/plan.ts";
import { applyPatchText } from "../src/extensions/patch/run.ts";
import { createHarness, getToolResult, type Harness } from "./suite/harness.ts";

/** A patch envelope around `lines`. */
function patch(...lines: string[]): string {
	return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

/** The chunks of the single update hunk in `text`, which must parse. */
function updateChunks(text: string): readonly UpdateFileChunk[] {
	const parsed = parsePatch(text);
	if (!parsed.ok) throw new Error(`expected a valid patch, got: ${parsed.error}`);
	const hunk = parsed.hunks[0];
	if (hunk.type !== "update") throw new Error(`expected an update hunk, got '${hunk.type}'`);
	return hunk.chunks;
}

/** The message `applyPatchText` rejected with. */
async function failure(text: string, cwd: string, options?: { allowOutsideCwd?: boolean }): Promise<string> {
	try {
		await applyPatchText(text, cwd, options ?? {});
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	throw new Error("expected the patch to fail");
}

describe("patch parser", () => {
	it("rejects a patch whose first line is not the begin marker", () => {
		const parsed = parsePatch("*** Add File: a.txt\n+hi\n*** End Patch");
		expect(parsed).toEqual({ ok: false, error: "The first line of the patch must be '*** Begin Patch'" });
	});

	it("rejects an empty patch", () => {
		const parsed = parsePatch("");
		expect(parsed).toEqual({ ok: false, error: "The first line of the patch must be '*** Begin Patch'" });
	});

	it("rejects a patch whose last line is not the end marker", () => {
		const parsed = parsePatch("*** Begin Patch\n*** Add File: a.txt\n+hi");
		expect(parsed).toEqual({ ok: false, error: "The last line of the patch must be '*** End Patch'" });
	});

	it("rejects a begin marker that is also the last line", () => {
		const parsed = parsePatch("*** Begin Patch");
		expect(parsed).toEqual({ ok: false, error: "The last line of the patch must be '*** End Patch'" });
	});

	it("rejects an unknown hunk header", () => {
		const parsed = parsePatch(patch("*** Rename File: a.txt"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.error).toContain("Invalid hunk at line 2");
		expect(parsed.error).toContain("is not a valid hunk header");
	});

	it("rejects an Add File body line without a leading +", () => {
		const parsed = parsePatch(patch("*** Add File: a.txt", "+first", "second"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.error).toContain("Invalid hunk at line 4");
		expect(parsed.error).toContain("expected a line starting with '+', got 'second'");
	});

	it("rejects a body line after a Delete File header", () => {
		const parsed = parsePatch(patch("*** Delete File: a.txt", "-gone"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.error).toContain("Delete hunks do not contain body lines");
	});

	it("rejects an update body line that starts with no marker", () => {
		const parsed = parsePatch(patch("*** Update File: a.txt", "@@", " keep", "oops"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.error).toContain("Expected update hunk to start with a @@ context marker, got: 'oops'");
	});

	it("rejects an update hunk with no lines at all", () => {
		const parsed = parsePatch(patch("*** Update File: a.txt"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.error).toBe("Invalid hunk at line 2: Update file hunk for path 'a.txt' is empty");
	});

	it("rejects an empty move destination", () => {
		const parsed = parsePatch(patch("*** Update File: a.txt", "*** Move to:", "@@", "-a", "+b"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.error).toBe("Invalid hunk at line 3: Move destination for 'a.txt' must not be empty");
	});

	it("parses all three hunk types, a move and several @@ chunks", () => {
		const text = patch(
			"*** Add File: hello.txt",
			"+Hello world",
			"*** Update File: src/app.py",
			"*** Move to: src/main.py",
			"@@ def greet():",
			'-print("Hi")',
			'+print("Hello, world!")',
			"@@ def bye():",
			'-print("Bye")',
			'+print("Goodbye!")',
			"*** Delete File: obsolete.txt",
		);
		const parsed = parsePatch(text);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.hunks).toEqual([
			{ type: "add", path: "hello.txt", contents: "Hello world\n" },
			{
				type: "update",
				path: "src/app.py",
				movePath: "src/main.py",
				chunks: [
					{ oldLines: ['print("Hi")'], newLines: ['print("Hello, world!")'], changeContext: "def greet():" },
					{ oldLines: ['print("Bye")'], newLines: ['print("Goodbye!")'], changeContext: "def bye():" },
				],
			},
			{ type: "delete", path: "obsolete.txt" },
		]);
	});

	it("parses a heredoc-wrapped envelope", () => {
		const inner = patch("*** Add File: a.txt", "+hi");
		const parsed = parsePatch(`cat <<'EOF'\n${inner}\nEOF`);
		expect(parsed).toEqual({ ok: true, hunks: [{ type: "add", path: "a.txt", contents: "hi\n" }] });
	});

	it("parses CRLF patch text and an Environment ID preamble", () => {
		const crlf = ["*** Begin Patch", "*** Environment ID: e1", "*** Add File: a.txt", "+hi", "*** End Patch"];
		const parsed = parsePatch(crlf.join("\r\n"));
		expect(parsed).toEqual({ ok: true, hunks: [{ type: "add", path: "a.txt", contents: "hi\n" }] });
	});

	it("parses an Add File section with no body as an empty file", () => {
		const parsed = parsePatch(patch("*** Add File: empty.txt"));
		expect(parsed).toEqual({ ok: true, hunks: [{ type: "add", path: "empty.txt", contents: "" }] });
	});

	it("accepts an envelope with no sections", () => {
		expect(parsePatch(patch())).toEqual({ ok: true, hunks: [] });
	});
});

describe("patch context matching", () => {
	it("applies a chunk that matches exactly", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", " one", "-two", "+TWO"));
		const updated = applyUpdateChunks("a.txt", chunks, "one\ntwo\nthree\n");
		expect(updated.content).toBe("one\nTWO\nthree\n");
	});

	it("matches a line whose trailing whitespace differs", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", "-const a = 1;", "+const a = 2;"));
		expect(applyUpdateChunks("a.txt", chunks, "const a = 1;   \n").content).toBe("const a = 2;\n");
	});

	it("matches a line whose leading indentation differs", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", "-const a = 1;", "+const a = 2;"));
		expect(applyUpdateChunks("a.txt", chunks, "\t\tconst a = 1;\n").content).toBe("const a = 2;\n");
	});

	it("matches smart quotes, em dashes and non-breaking spaces", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", '-// "q" - text here', "+// replaced"));
		const original = "// \u201Cq\u201D \u2014 text\u00A0here\n";
		expect(applyUpdateChunks("a.txt", chunks, original).content).toBe("// replaced\n");
	});

	it("prefers the last occurrence for a chunk marked End of File", () => {
		const eof = patch("*** Update File: a.txt", "@@", " foo", "-bar", "+baz", "*** End of File");
		const updated = applyUpdateChunks("a.txt", updateChunks(eof), "foo\nbar\nfoo\nbar\n");
		expect(updated.content).toBe("foo\nbar\nfoo\nbaz\n");
	});

	it("matches the first occurrence without the End of File marker", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", " foo", "-bar", "+baz"));
		const updated = applyUpdateChunks("a.txt", chunks, "foo\nbar\nfoo\nbar\n");
		expect(updated.content).toBe("foo\nbaz\nfoo\nbar\n");
	});

	it("fails on a context line that is not in the file and shows the expected lines", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", " one", "-goodbye", "+hello"));
		const expected = "Failed to find expected lines in a.txt:\none\ngoodbye";
		expect(() => applyUpdateChunks("a.txt", chunks, "one\ntwo\n")).toThrow(expected);
	});

	it("fails when the @@ anchor is not in the file", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@ missing anchor", "-one", "+ONE"));
		const expected = "Failed to find context 'missing anchor' in a.txt";
		expect(() => applyUpdateChunks("a.txt", chunks, "one\n")).toThrow(expected);
	});

	it("appends a chunk that only adds lines at the end of the file", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", "+appended"));
		expect(applyUpdateChunks("a.txt", chunks, "one\n").content).toBe("one\nappended\n");
	});

	it("reports how many blank lines it could not find", () => {
		const chunks = updateChunks(patch("*** Update File: a.txt", "@@", "-", "-", "+kept"));
		const expected = "Failed to find 2 consecutive blank lines in a.txt";
		expect(() => applyUpdateChunks("a.txt", chunks, "one\ntwo\n")).toThrow(expected);
	});
});

describe("patch on the filesystem", () => {
	const roots: string[] = [];

	function makeWorkspace(): { root: string; cwd: string } {
		const root = mkdtempSync(join(tmpdir(), "pi-oc-patch-"));
		roots.push(root);
		const cwd = join(root, "work");
		mkdirSync(cwd, { recursive: true });
		return { root, cwd };
	}

	afterEach(() => {
		while (roots.length > 0) {
			const root = roots.pop();
			if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
		}
	});

	it("creates a file and its parent directories", async () => {
		const { cwd } = makeWorkspace();
		const text = patch("*** Add File: src/deep/hello.txt", "+Hello world");
		const result = await applyPatchText(text, cwd);
		expect(readFileSync(join(cwd, "src/deep/hello.txt"), "utf-8")).toBe("Hello world\n");
		expect(result.details.totalAdded).toBe(1);
		expect(result.details.totalRemoved).toBe(0);
		expect(result.details.files[0]).toMatchObject({ path: "src/deep/hello.txt", status: "added", added: 1 });
	});

	it("creates an empty file from a section with no body lines", async () => {
		const { cwd } = makeWorkspace();
		await applyPatchText(patch("*** Add File: empty.txt"), cwd);
		expect(readFileSync(join(cwd, "empty.txt"), "utf-8")).toBe("");
	});

	it("overwrites an existing file and reports it as modified", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "old\nlines\n");
		const result = await applyPatchText(patch("*** Add File: a.txt", "+new"), cwd);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("new\n");
		expect(result.details.files[0]).toMatchObject({ status: "modified", added: 1, removed: 2 });
	});

	it("deletes a file", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "gone.txt"), "bye\n");
		const result = await applyPatchText(patch("*** Delete File: gone.txt"), cwd);
		expect(existsSync(join(cwd, "gone.txt"))).toBe(false);
		expect(result.details.files[0]).toMatchObject({ status: "deleted", added: 0, removed: 1 });
	});

	it("refuses to delete a file that is not there", async () => {
		const { cwd } = makeWorkspace();
		const message = await failure(patch("*** Delete File: missing.txt"), cwd);
		expect(message).toContain("missing.txt: cannot delete a file that does not exist");
		expect(message).toContain("Nothing was written.");
	});

	it("refuses to update a file that is not there", async () => {
		const { cwd } = makeWorkspace();
		const text = patch("*** Update File: missing.txt", "@@", "-a", "+b");
		const message = await failure(text, cwd);
		expect(message).toContain("missing.txt: cannot update a file that does not exist");
	});

	it("applies several @@ chunks to one file", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "head\nalpha\nmiddle\nbeta\ntail\n");
		const text = patch("*** Update File: a.txt", "@@ head", "-alpha", "+ALPHA", "@@ middle", "-beta", "+BETA");
		await applyPatchText(text, cwd);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("head\nALPHA\nmiddle\nBETA\ntail\n");
	});

	it("moves a file and writes the update to the destination", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "app.py"), 'def greet():\n    print("Hi")\n');
		const text = patch(
			"*** Update File: app.py",
			"*** Move to: src/main.py",
			"@@ def greet():",
			'-    print("Hi")',
			'+    print("Hello, world!")',
		);
		const result = await applyPatchText(text, cwd);
		expect(existsSync(join(cwd, "app.py"))).toBe(false);
		expect(readFileSync(join(cwd, "src/main.py"), "utf-8")).toBe('def greet():\n    print("Hello, world!")\n');
		expect(result.details.files[0]).toMatchObject({ path: "app.py", movePath: "src/main.py", status: "moved" });
	});

	it("refuses to move onto an existing file", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "one\n");
		writeFileSync(join(cwd, "b.txt"), "two\n");
		const text = patch("*** Update File: a.txt", "*** Move to: b.txt", "@@", "-one", "+ONE");
		const message = await failure(text, cwd);
		expect(message).toContain("cannot move onto 'b.txt': that file already exists");
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("one\n");
	});

	it("refuses two sections that change the same file", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "duplicate.txt"), "one\ntwo\n");
		const text = patch(
			"*** Update File: duplicate.txt",
			"@@",
			"-one",
			"+ONE",
			"*** Update File: duplicate.txt",
			"@@",
			"-two",
			"+TWO",
		);
		const message = await failure(text, cwd);
		expect(message).toContain("another section of this patch already changes");
		expect(readFileSync(join(cwd, "duplicate.txt"), "utf-8")).toBe("one\ntwo\n");
	});

	it("rejects an envelope with no sections", async () => {
		const { cwd } = makeWorkspace();
		const message = await failure(patch(), cwd);
		expect(message).toContain("The patch contains no file sections.");
	});

	it("keeps CRLF line endings", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "one\r\ntwo\r\nthree\r\n");
		await applyPatchText(patch("*** Update File: a.txt", "@@", "-two", "+TWO"), cwd);
		const written = readFileSync(join(cwd, "a.txt"), "utf-8");
		expect(written).toBe("one\r\nTWO\r\nthree\r\n");
		expect(written.replace(/\r\n/g, "")).not.toContain("\n");
	});

	it("keeps a byte order mark on update without doubling it", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "\uFEFFone\ntwo\n");
		await applyPatchText(patch("*** Update File: a.txt", "@@", "-two", "+TWO"), cwd);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("\uFEFFone\nTWO\n");
	});

	it("keeps a byte order mark the added file brings itself", async () => {
		const { cwd } = makeWorkspace();
		await applyPatchText(patch("*** Add File: a.txt", "+\uFEFFhello"), cwd);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("\uFEFFhello\n");
	});

	it("writes nothing when a later section fails to match", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "one\n");
		writeFileSync(join(cwd, "b.txt"), "two\n");
		writeFileSync(join(cwd, "c.txt"), "three\n");
		const text = patch(
			"*** Update File: a.txt",
			"@@",
			"-one",
			"+ONE",
			"*** Update File: b.txt",
			"@@",
			"-two",
			"+TWO",
			"*** Update File: c.txt",
			"@@",
			"-not in the file",
			"+THREE",
		);
		const message = await failure(text, cwd);
		expect(message).toContain("Patch not applied: 1 of 3 file section(s) failed.");
		expect(message).toContain("c.txt: Failed to find expected lines in c.txt");
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("one\n");
		expect(readFileSync(join(cwd, "b.txt"), "utf-8")).toBe("two\n");
		expect(readFileSync(join(cwd, "c.txt"), "utf-8")).toBe("three\n");
	});

	it("lists every failing section at once", async () => {
		const { cwd } = makeWorkspace();
		const text = patch("*** Delete File: one.txt", "*** Update File: two.txt", "@@", "-a", "+b");
		const message = await failure(text, cwd);
		expect(message).toContain("Patch not applied: 2 of 2 file section(s) failed.");
	});

	it("rejects a relative path that leaves the working directory", async () => {
		const { root, cwd } = makeWorkspace();
		const message = await failure(patch("*** Add File: ../outside.txt", "+nope"), cwd);
		expect(message).toContain("resolve outside the working directory");
		expect(message).toContain("../outside.txt");
		expect(existsSync(join(root, "outside.txt"))).toBe(false);
	});

	it("rejects an absolute path outside the working directory", async () => {
		const { root, cwd } = makeWorkspace();
		const outside = join(root, "absolute.txt");
		const message = await failure(patch(`*** Add File: ${outside}`, "+nope"), cwd);
		expect(message).toContain("resolve outside the working directory");
		expect(existsSync(outside)).toBe(false);
	});

	it("rejects a move destination outside the working directory", async () => {
		const { root, cwd } = makeWorkspace();
		writeFileSync(join(cwd, "a.txt"), "one\n");
		const text = patch("*** Update File: a.txt", "*** Move to: ../escaped.txt", "@@", "-one", "+ONE");
		const message = await failure(text, cwd);
		expect(message).toContain("../escaped.txt");
		expect(existsSync(join(root, "escaped.txt"))).toBe(false);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("one\n");
	});

	it("rejects a path that leaves the working directory through a symlink", async () => {
		const { root, cwd } = makeWorkspace();
		mkdirSync(join(root, "outside"));
		symlinkSync(join(root, "outside"), join(cwd, "link"));
		const message = await failure(patch("*** Add File: link/escaped.txt", "+nope"), cwd);
		expect(message).toContain("resolve outside the working directory");
		expect(existsSync(join(root, "outside/escaped.txt"))).toBe(false);
	});

	it("allows a nested path inside the working directory", async () => {
		const { cwd } = makeWorkspace();
		await applyPatchText(patch("*** Add File: nested/deep/ok.txt", "+inside"), cwd);
		expect(readFileSync(join(cwd, "nested/deep/ok.txt"), "utf-8")).toBe("inside\n");
	});

	it("allows an outside path only when the option says so", async () => {
		const { root, cwd } = makeWorkspace();
		const text = patch("*** Add File: ../allowed.txt", "+outside");
		await applyPatchText(text, cwd, { allowOutsideCwd: true });
		expect(readFileSync(join(root, "allowed.txt"), "utf-8")).toBe("outside\n");
	});

	it("adds, updates, moves and deletes in one envelope", async () => {
		const { cwd } = makeWorkspace();
		writeFileSync(join(cwd, "app.py"), 'def greet():\n    print("Hi")\n');
		writeFileSync(join(cwd, "obsolete.txt"), "stale\n");
		const text = patch(
			"*** Add File: hello.txt",
			"+Hello world",
			"*** Update File: app.py",
			"*** Move to: main.py",
			"@@ def greet():",
			'-    print("Hi")',
			'+    print("Hello, world!")',
			"*** Delete File: obsolete.txt",
		);
		const result = await applyPatchText(text, cwd);
		expect(readFileSync(join(cwd, "hello.txt"), "utf-8")).toBe("Hello world\n");
		expect(readFileSync(join(cwd, "main.py"), "utf-8")).toBe('def greet():\n    print("Hello, world!")\n');
		expect(existsSync(join(cwd, "obsolete.txt"))).toBe(false);
		expect(result.details.files.map((file) => file.status)).toEqual(["added", "moved", "deleted"]);
		expect(result.summary).toContain("Applied patch to 3 file(s)");
	});

	it("does not write when the call is aborted before it starts", async () => {
		const { cwd } = makeWorkspace();
		const controller = new AbortController();
		controller.abort();
		const run = applyPatchText(patch("*** Add File: a.txt", "+hi"), cwd, {}, controller.signal);
		await expect(run).rejects.toThrow("Operation aborted");
		expect(existsSync(join(cwd, "a.txt"))).toBe(false);
	});
});

describe("patch tool in a session", () => {
	const harnesses: Harness[] = [];
	const roots: string[] = [];

	afterEach(() => {
		for (const open of harnesses.splice(0)) open.cleanup();
		for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	async function createPatchHarness(activate: boolean): Promise<{ harness: Harness; cwd: string }> {
		const cwd = mkdtempSync(join(tmpdir(), "pi-oc-patch-session-"));
		roots.push(cwd);
		const patchHarness = await createHarness({
			cwd,
			extensionFactories: [{ factory: createPatchExtension({ cwd }) }],
			...(activate ? { initialActiveToolNames: ["patch"] } : {}),
		});
		await patchHarness.session.bindExtensions({});
		harnesses.push(patchHarness);
		return { harness: patchHarness, cwd };
	}

	it("registers the tool inactive so it only runs when it is activated", async () => {
		const { harness } = await createPatchHarness(false);
		expect(harness.session.getAllTools().map((tool) => tool.name)).toContain("patch");
		expect(harness.session.getActiveToolNames()).not.toContain("patch");
	});

	it("applies a patch the model asked for", async () => {
		const { harness, cwd } = await createPatchHarness(true);
		writeFileSync(join(cwd, "app.ts"), "const greeting = 'Hi';\n");
		const patchText = patch(
			"*** Add File: notes.md",
			"+# Notes",
			"*** Update File: app.ts",
			"@@",
			"-const greeting = 'Hi';",
			"+const greeting = 'Hello';",
		);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("patch", { patchText })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = getToolResult(harness, "patch");
		expect(result.isError).toBe(false);
		const details = result.details as unknown as PatchToolDetails;
		expect(details.files.map((file) => file.path)).toEqual(["notes.md", "app.ts"]);
		expect(details.totalAdded).toBe(2);
		expect(details.totalRemoved).toBe(1);
		expect(readFileSync(join(cwd, "notes.md"), "utf-8")).toBe("# Notes\n");
		expect(readFileSync(join(cwd, "app.ts"), "utf-8")).toBe("const greeting = 'Hello';\n");
	});

	it("reports a bad context as a tool error and lets the model answer", async () => {
		const { harness, cwd } = await createPatchHarness(true);
		writeFileSync(join(cwd, "app.ts"), "const greeting = 'Hi';\n");
		const patchText = patch("*** Update File: app.ts", "@@", "-const greeting = 'Nope';", "+x");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("patch", { patchText })], { stopReason: "toolUse" }),
			fauxAssistantMessage("the context did not match"),
		]);

		await harness.session.prompt("go");

		const result = getToolResult(harness, "patch");
		expect(result.isError).toBe(true);
		const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		expect(text).toContain("Failed to find expected lines in app.ts");
		expect(readFileSync(join(cwd, "app.ts"), "utf-8")).toBe("const greeting = 'Hi';\n");
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant" });
	});

	it("accepts the envelope under the name `patch` as well", async () => {
		const { harness, cwd } = await createPatchHarness(true);
		const patchText = patch("*** Add File: a.txt", "+aliased");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("patch", { patch: patchText })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getToolResult(harness, "patch").isError).toBe(false);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("aliased\n");
	});
});
