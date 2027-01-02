/**
 * Tests for the auto-format extension (oc-auto-format slug).
 * All tests are hermetic: they use a temp dir with fake formatter scripts.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAutoFormatExtension } from "../src/extensions/auto-format/index.ts";
import type { BuiltinFormatter } from "../src/extensions/auto-format/presets.ts";
import { BUILTIN_FORMATTERS } from "../src/extensions/auto-format/presets.ts";
import { findFormatterForFile, formatFile, resolveBinary } from "../src/extensions/auto-format/runner.ts";
import { createHarness, getToolResult, type Harness } from "./suite/harness.ts";

// ---------------------------------------------------------------------------
// Temp dir + fake formatter scripts
// ---------------------------------------------------------------------------

let tmpDir: string;
let binDir: string;

function writeFakeFormatter(name: string, script: string): void {
	const p = join(binDir, name);
	writeFileSync(p, script);
	chmodSync(p, 0o755);
}

beforeEach(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "oc-auto-format-"));
	binDir = mkdtempSync(join(tmpdir(), "oc-auto-format-bin-"));

	// goodfmt: overwrites file with FORMATTED_CONTENT\n
	writeFakeFormatter("goodfmt", "#!/bin/sh\nprintf 'FORMATTED_CONTENT\\n' > \"$1\"\n");

	// noopfmt: exits 0 without touching the file (same bytes = changed: false)
	writeFakeFormatter("noopfmt", "#!/bin/sh\nexit 0\n");

	// brokenfmt: writes CORRUPTED_PARTIAL then exits 2
	writeFakeFormatter("brokenfmt", "#!/bin/sh\nprintf 'CORRUPTED_PARTIAL' > \"$1\"\nexit 2\n");

	// slowfmt: hangs indefinitely
	writeFakeFormatter("slowfmt", "#!/bin/sh\nsleep 300\n");
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
	rmSync(binDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// findFormatterForFile
// ---------------------------------------------------------------------------

describe("findFormatterForFile", () => {
	it("matches .ts files to biome by default", () => {
		const result = findFormatterForFile("foo.ts", [...BUILTIN_FORMATTERS]);
		expect(result?.id).toBe("biome");
	});

	it("matches .TS (uppercase) to biome (case-insensitive)", () => {
		const result = findFormatterForFile("foo.TS", [...BUILTIN_FORMATTERS]);
		expect(result?.id).toBe("biome");
	});

	it("returns undefined for unknown extension .xyz", () => {
		const result = findFormatterForFile("foo.xyz", [...BUILTIN_FORMATTERS]);
		expect(result).toBeUndefined();
	});

	it("skips biome when disabledIds includes biome, falls back to prettier for .ts", () => {
		const result = findFormatterForFile("foo.ts", [...BUILTIN_FORMATTERS], ["biome"]);
		expect(result?.id).toBe("prettier");
	});

	it("custom preset takes precedence over defaults when passed first", () => {
		const customFmt: BuiltinFormatter = {
			id: "custom-ts",
			extensions: [".ts"],
			command: (f) => ["customfmt", f],
		};
		const result = findFormatterForFile("foo.ts", [customFmt, ...BUILTIN_FORMATTERS]);
		expect(result?.id).toBe("custom-ts");
	});
});

// ---------------------------------------------------------------------------
// resolveBinary
// ---------------------------------------------------------------------------

describe("resolveBinary", () => {
	it("prefers local node_modules/.bin over PATH binary when both executable", () => {
		const localBinDir = join(tmpDir, "node_modules", ".bin");
		mkdirSync(localBinDir, { recursive: true });
		const localBin = join(localBinDir, "goodfmt");
		writeFileSync(localBin, `#!/usr/bin/env node\nprocess.exit(0);\n`);
		chmodSync(localBin, 0o755);

		const result = resolveBinary("goodfmt", tmpDir, binDir);
		expect(result).toBe(localBin);
	});

	it("falls back to PATH when local .bin has non-executable file", () => {
		const localBinDir = join(tmpDir, "node_modules", ".bin");
		mkdirSync(localBinDir, { recursive: true });
		const localBin = join(localBinDir, "goodfmt");
		writeFileSync(localBin, `#!/usr/bin/env node\nprocess.exit(0);\n`);
		chmodSync(localBin, 0o644); // not executable

		const result = resolveBinary("goodfmt", tmpDir, binDir);
		expect(result).toBe(join(binDir, "goodfmt"));
	});

	it("returns undefined for unknown binary", () => {
		const result = resolveBinary("nonexistent-binary-xyz123", tmpDir, binDir);
		expect(result).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// formatFile - basic cases
// ---------------------------------------------------------------------------

describe("formatFile", () => {
	function makePreset(name: string, ext: string): BuiltinFormatter {
		return {
			id: name,
			extensions: [ext],
			command: (f) => [name, f],
		};
	}

	it("goodfmt: ok=true, changed=true, file content is FORMATTED_CONTENT", async () => {
		const filePath = join(tmpDir, "file.foo");
		writeFileSync(filePath, "original content\n");

		const result = await formatFile(filePath, {
			presets: [makePreset("goodfmt", ".foo")],
			cwd: tmpDir,
			env: { ...process.env, PATH: binDir },
		});

		expect(result.ok).toBe(true);
		expect(result.changed).toBe(true);
		expect(result.ran).toBe(true);
		expect(readFileSync(filePath, "utf8")).toBe("FORMATTED_CONTENT\n");
	});

	it("noopfmt: ok=true, changed=false", async () => {
		const filePath = join(tmpDir, "file.foo");
		writeFileSync(filePath, "some content\n");

		const result = await formatFile(filePath, {
			presets: [makePreset("noopfmt", ".foo")],
			cwd: tmpDir,
			env: { ...process.env, PATH: binDir },
		});

		expect(result.ok).toBe(true);
		expect(result.changed).toBe(false);
		expect(result.ran).toBe(true);
	});

	it("brokenfmt: ok=false, file restored to original (ORIGINAL_DATA)", async () => {
		const filePath = join(tmpDir, "file.foo");
		writeFileSync(filePath, "ORIGINAL_DATA");

		const result = await formatFile(filePath, {
			presets: [makePreset("brokenfmt", ".foo")],
			cwd: tmpDir,
			env: { ...process.env, PATH: binDir },
		});

		expect(result.ok).toBe(false);
		expect(result.changed).toBe(false);
		expect(readFileSync(filePath, "utf8")).toBe("ORIGINAL_DATA");
	});

	it("slowfmt timeout: resolves under 2s with ok=false, file unchanged", async () => {
		const filePath = join(tmpDir, "file.foo");
		writeFileSync(filePath, "original\n");

		const start = Date.now();
		const result = await formatFile(filePath, {
			presets: [makePreset("slowfmt", ".foo")],
			cwd: tmpDir,
			timeoutMs: 150,
			env: { ...process.env, PATH: binDir },
		});
		const elapsed = Date.now() - start;

		expect(result.ok).toBe(false);
		expect(elapsed).toBeLessThan(2000);
		expect(readFileSync(filePath, "utf8")).toBe("original\n");
	});

	it("returns skipped result for missing binary (binary not installed)", async () => {
		const filePath = join(tmpDir, "file.foo");
		writeFileSync(filePath, "content\n");

		const result = await formatFile(filePath, {
			presets: [makePreset("nonexistent-bin-xyz", ".foo")],
			cwd: tmpDir,
			env: { ...process.env, PATH: binDir },
		});

		expect(result.ran).toBe(false);
		expect(result.ok).toBe(true);
		expect(result.skippedReason).toContain("binary not installed");
	});
});

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

describe("formatFile path safety", () => {
	function makePreset(name: string, ext: string): BuiltinFormatter {
		return {
			id: name,
			extensions: [ext],
			command: (f) => [name, f],
		};
	}

	it("rejects ../outside.ts path outside cwd", async () => {
		const outsideDir = mkdtempSync(join(tmpdir(), "oc-outside-"));
		try {
			const outsideFile = join(outsideDir, "outside.ts");
			writeFileSync(outsideFile, "outside content\n");

			// Relative path escaping cwd
			const escapePath = join(tmpDir, "..", outsideFile);
			const result = await formatFile(escapePath, {
				presets: [makePreset("goodfmt", ".ts")],
				cwd: tmpDir,
				env: { ...process.env, PATH: binDir },
			});

			expect(result.ran).toBe(false);
			// outside file should be untouched
			expect(readFileSync(outsideFile, "utf8")).toBe("outside content\n");
		} finally {
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("rejects symlink inside cwd pointing outside, skippedReason mentions symlink", async () => {
		const outsideDir = mkdtempSync(join(tmpdir(), "oc-outside2-"));
		try {
			const outsideFile = join(outsideDir, "target.ts");
			writeFileSync(outsideFile, "outside target\n");

			const linkPath = join(tmpDir, "link.ts");
			symlinkSync(outsideFile, linkPath);

			const result = await formatFile(linkPath, {
				presets: [makePreset("goodfmt", ".ts")],
				cwd: tmpDir,
				env: { ...process.env, PATH: binDir },
			});

			expect(result.ran).toBe(false);
			expect(result.skippedReason).toContain("symlink");
			// target untouched
			expect(readFileSync(outsideFile, "utf8")).toBe("outside target\n");
		} finally {
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("shell-injection filename is handled safely (no PWNED file created)", async () => {
		const weirdName = "weird; touch PWNED.ts";
		const filePath = join(tmpDir, weirdName);
		writeFileSync(filePath, "original\n");

		const result = await formatFile(filePath, {
			presets: [makePreset("goodfmt", ".ts")],
			cwd: tmpDir,
			env: { ...process.env, PATH: binDir },
		});

		// Should have formatted successfully (metacharacters are just filename chars in shell:false)
		expect(result.ok).toBe(true);
		expect(result.ran).toBe(true);
		expect(readFileSync(filePath, "utf8")).toBe("FORMATTED_CONTENT\n");

		// No PWNED files created
		expect(existsSync(join(tmpDir, "PWNED"))).toBe(false);
		expect(existsSync(join(tmpDir, "PWNED.ts"))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Extension harness tests
// ---------------------------------------------------------------------------

describe("auto-format extension (harness)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	function makeCustomPreset(formatterName: string, ext: string): BuiltinFormatter {
		return {
			id: formatterName,
			extensions: [ext],
			command: (f) => [formatterName, f],
		};
	}

	it("edit on .foo file triggers goodfmt, result content includes [auto-format] and file is formatted", async () => {
		const harness = await createHarness({
			extensionFactories: [
				{
					factory: createAutoFormatExtension({
						enabled: true,
						formatters: [makeCustomPreset("goodfmt", ".foo")],
						env: { ...process.env, PATH: binDir },
					}),
				},
			],
			tools: [
				{
					name: "edit",
					label: "edit",
					description: "Edit a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async (_id, input) => {
						writeFileSync(input.path, "unformatted\n");
						return { content: [{ type: "text" as const, text: "ok" }], details: undefined };
					},
				},
			],
			initialActiveToolNames: ["edit"],
		});
		harnesses.push(harness);

		const filePath = join(harness.tempDir, "file.foo");
		writeFileSync(filePath, "unformatted\n");

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("edit", { path: filePath }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("edit the file");

		const result = getToolResult(harness, "edit");
		const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		expect(text).toContain("[auto-format]");
		expect(readFileSync(filePath, "utf8")).toBe("FORMATTED_CONTENT\n");
	});

	it("edit with noopfmt: result content does NOT include [auto-format]", async () => {
		const harness = await createHarness({
			extensionFactories: [
				{
					factory: createAutoFormatExtension({
						enabled: true,
						formatters: [makeCustomPreset("noopfmt", ".foo")],
						env: { ...process.env, PATH: binDir },
					}),
				},
			],
			tools: [
				{
					name: "edit",
					label: "edit",
					description: "Edit a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async (_id, input) => {
						writeFileSync(input.path, "content\n");
						return { content: [{ type: "text" as const, text: "ok" }], details: undefined };
					},
				},
			],
			initialActiveToolNames: ["edit"],
		});
		harnesses.push(harness);

		const filePath = join(harness.tempDir, "file.foo");
		writeFileSync(filePath, "content\n");

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("edit", { path: filePath }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("edit the file");

		const result = getToolResult(harness, "edit");
		const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		expect(text).not.toContain("[auto-format]");
	});

	it("default disabled extension: edit result unchanged, file stays unformatted", async () => {
		const harness = await createHarness({
			extensionFactories: [
				{
					factory: createAutoFormatExtension(), // no enabled, no flag
				},
			],
			tools: [
				{
					name: "edit",
					label: "edit",
					description: "Edit a file",
					parameters: Type.Object({ path: Type.String() }),
					execute: async (_id, input) => {
						writeFileSync(input.path, "unformatted\n");
						return { content: [{ type: "text" as const, text: "ok" }], details: undefined };
					},
				},
			],
			initialActiveToolNames: ["edit"],
		});
		harnesses.push(harness);

		const filePath = join(harness.tempDir, "file.foo");
		writeFileSync(filePath, "unformatted\n");

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("edit", { path: filePath }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("edit the file");

		const result = getToolResult(harness, "edit");
		const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		expect(text).not.toContain("[auto-format]");
		expect(readFileSync(filePath, "utf8")).toBe("unformatted\n");
	});
});
