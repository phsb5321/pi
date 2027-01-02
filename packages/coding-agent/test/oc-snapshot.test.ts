/**
 * Tests for the snapshot extension: SnapshotCore and createSnapshotExtension.
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../src/core/extensions/types.ts";
import { SnapshotCore } from "../src/extensions/snapshot/core.ts";
import { parseDiff } from "../src/extensions/snapshot/diff-parser.ts";
import { createSnapshotCore, createSnapshotExtension } from "../src/extensions/snapshot/index.ts";
import { SnapshotManager } from "../src/extensions/snapshot/manager.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-snap-test-"));
}

function gitInit(dir: string): void {
	execSync("git init -q", { cwd: dir });
}

function gitAdd(dir: string): void {
	execSync("git -c core.fsmonitor=false add .", { cwd: dir });
}

function makeCore(cwd: string, storageDir: string): SnapshotCore {
	return new SnapshotCore({ cwd, storageDir, enabled: true });
}

function gitIndexHash(gitDir: string): string {
	const indexPath = join(gitDir, "index");
	if (!existsSync(indexPath)) return "";
	return createHash("sha256").update(readFileSync(indexPath)).digest("hex");
}

// ---------------------------------------------------------------------------
// parseDiff unit tests
// ---------------------------------------------------------------------------

describe("parseDiff", () => {
	it("returns empty for empty output", () => {
		expect(parseDiff("")).toEqual([]);
		expect(parseDiff("   \n")).toEqual([]);
	});

	it("parses a modified file", () => {
		const input = [
			"diff --git a/foo.txt b/foo.txt",
			"index abc..def 100644",
			"--- a/foo.txt",
			"+++ b/foo.txt",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");
		const diffs = parseDiff(input);
		expect(diffs).toHaveLength(1);
		expect(diffs[0]!.path).toBe("foo.txt");
		expect(diffs[0]!.type).toBe("modified");
		expect(diffs[0]!.additions).toBe(1);
		expect(diffs[0]!.deletions).toBe(1);
	});

	it("parses an added file", () => {
		const input = [
			"diff --git a/new.txt b/new.txt",
			"new file mode 100644",
			"index 0000000..abc1234",
			"--- /dev/null",
			"+++ b/new.txt",
			"@@ -0,0 +1 @@",
			"+hello",
		].join("\n");
		const diffs = parseDiff(input);
		expect(diffs[0]!.type).toBe("added");
		expect(diffs[0]!.path).toBe("new.txt");
		expect(diffs[0]!.additions).toBe(1);
		expect(diffs[0]!.deletions).toBe(0);
	});

	it("parses a deleted file", () => {
		const input = [
			"diff --git a/gone.txt b/gone.txt",
			"deleted file mode 100644",
			"index abc1234..0000000",
			"--- a/gone.txt",
			"+++ /dev/null",
			"@@ -1 +0,0 @@",
			"-bye",
		].join("\n");
		const diffs = parseDiff(input);
		expect(diffs[0]!.type).toBe("deleted");
		expect(diffs[0]!.path).toBe("gone.txt");
	});

	it("marks binary files", () => {
		const input = [
			"diff --git a/img.png b/img.png",
			"new file mode 100644",
			"index 0000000..abc",
			"Binary files /dev/null and b/img.png differ",
		].join("\n");
		const diffs = parseDiff(input);
		expect(diffs[0]!.binary).toBe(true);
		expect(diffs[0]!.type).toBe("added");
	});

	it("parses multiple files in one diff", () => {
		const input = [
			"diff --git a/a.txt b/a.txt",
			"index 1..2 100644",
			"--- a/a.txt",
			"+++ b/a.txt",
			"@@ -1 +1 @@",
			"-a",
			"+b",
			"diff --git a/c.txt b/c.txt",
			"new file mode 100644",
			"index 0000000..abc",
			"--- /dev/null",
			"+++ b/c.txt",
			"@@ -0,0 +1 @@",
			"+c",
		].join("\n");
		const diffs = parseDiff(input);
		expect(diffs).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// SnapshotManager unit tests
// ---------------------------------------------------------------------------

describe("SnapshotManager", () => {
	it("adds and retrieves records", () => {
		const mgr = new SnapshotManager();
		mgr.add({ turnIndex: 0, messageEntryId: "m0", treeId: "abc", timestamp: 1, label: "session-start" });
		expect(mgr.size()).toBe(1);
		expect(mgr.getLatest()?.treeId).toBe("abc");
	});

	it("finds by label", () => {
		const mgr = new SnapshotManager();
		mgr.add({ turnIndex: 0, messageEntryId: "m0", treeId: "abc", timestamp: 1, label: "session-start" });
		expect(mgr.findByLabel("session-start")?.treeId).toBe("abc");
		expect(mgr.findByLabel("missing")).toBeUndefined();
	});

	it("finds by tree prefix", () => {
		const mgr = new SnapshotManager();
		mgr.add({ turnIndex: 0, messageEntryId: "m0", treeId: "abcdef1234", timestamp: 1, label: "x" });
		expect(mgr.findByTreePrefix("abcdef")?.treeId).toBe("abcdef1234");
	});
});

// ---------------------------------------------------------------------------
// SnapshotCore integration tests (real git)
// ---------------------------------------------------------------------------

describe("SnapshotCore", () => {
	let projectDir: string;
	let snapDir: string;

	beforeEach(() => {
		projectDir = tempDir();
		snapDir = tempDir();
	});

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true });
		rmSync(snapDir, { recursive: true, force: true });
	});

	it("capture returns a tree hash on a non-git directory", async () => {
		writeFileSync(join(projectDir, "hello.txt"), "hello\n");
		const core = makeCore(projectDir, snapDir);
		const id = await core.capture();
		expect(id).toBeDefined();
		expect(typeof id).toBe("string");
		expect(id!.length).toBeGreaterThan(0);
	});

	it("capture returns a tree hash on a git-initialized directory", async () => {
		gitInit(projectDir);
		writeFileSync(join(projectDir, "tracked.txt"), "one\n");
		gitAdd(projectDir);
		const core = makeCore(projectDir, snapDir);
		const id = await core.capture();
		expect(id).toBeDefined();
	});

	it("capture returns undefined when disabled", async () => {
		writeFileSync(join(projectDir, "f.txt"), "x");
		const core = new SnapshotCore({ cwd: projectDir, storageDir: snapDir, enabled: false });
		const id = await core.capture();
		expect(id).toBeUndefined();
	});

	it("createSnapshotCore factory creates a working core", async () => {
		writeFileSync(join(projectDir, "f.txt"), "y");
		const core = createSnapshotCore({ cwd: projectDir, storageDir: snapDir, enabled: true });
		const id = await core.capture();
		expect(id).toBeDefined();
	});

	it("does not modify user git index (zero pollution)", async () => {
		gitInit(projectDir);
		writeFileSync(join(projectDir, "tracked.txt"), "one\n");
		gitAdd(projectDir);

		const gitInternalDir = join(projectDir, ".git");
		// Settle the index: git status may refresh stat cache, so take baseline after it
		const statusBefore = execSync("git status --porcelain", { cwd: projectDir }).toString();
		const hashBefore = gitIndexHash(gitInternalDir);

		const core = makeCore(projectDir, snapDir);
		for (let i = 0; i < 5; i++) {
			await core.capture();
		}

		const hashAfter = gitIndexHash(gitInternalDir);
		const statusAfter = execSync("git status --porcelain", { cwd: projectDir }).toString();
		expect(hashAfter).toBe(hashBefore);
		expect(statusAfter).toBe(statusBefore);
	});

	it("files(t, t) returns empty array", async () => {
		writeFileSync(join(projectDir, "a.txt"), "x");
		const core = makeCore(projectDir, snapDir);
		const t = await core.capture();
		expect(t).toBeDefined();
		const changed = await core.files(t!, t!);
		expect(changed).toEqual([]);
	});

	it("files returns modified, added, and deleted paths", async () => {
		writeFileSync(join(projectDir, "a.txt"), "original");
		writeFileSync(join(projectDir, "b.txt"), "to-delete");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		expect(t1).toBeDefined();

		writeFileSync(join(projectDir, "a.txt"), "modified");
		rmSync(join(projectDir, "b.txt"));
		writeFileSync(join(projectDir, "d.txt"), "new");

		const t2 = await core.capture();
		expect(t2).toBeDefined();

		const changed = await core.files(t1!, t2!);
		expect(changed.sort()).toEqual(["a.txt", "b.txt", "d.txt"]);
	});

	it("files returns POSIX-slash paths", async () => {
		mkdirSync(join(projectDir, "sub"), { recursive: true });
		writeFileSync(join(projectDir, "sub", "file.txt"), "v1");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "sub", "file.txt"), "v2");
		const t2 = await core.capture();
		const changed = await core.files(t1!, t2!);
		expect(changed).toContain("sub/file.txt");
		expect(changed.every((p) => !p.includes("\\"))).toBe(true);
	});

	it("identical content produces same tree hash", async () => {
		writeFileSync(join(projectDir, "a.txt"), "same");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		const t2 = await core.capture();
		expect(t1).toBe(t2);
	});

	it("diff returns added type for new file", async () => {
		writeFileSync(join(projectDir, "a.txt"), "x");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "new.txt"), "hello\n");
		const t2 = await core.capture();
		const diffs = await core.diff({ from: t1!, to: t2! });
		const added = diffs.find((d) => d.path === "new.txt");
		expect(added?.type).toBe("added");
		expect(added?.additions).toBe(1);
	});

	it("diff returns deleted type for removed file", async () => {
		writeFileSync(join(projectDir, "del.txt"), "bye\n");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		rmSync(join(projectDir, "del.txt"));
		const t2 = await core.capture();
		const diffs = await core.diff({ from: t1!, to: t2! });
		const deleted = diffs.find((d) => d.path === "del.txt");
		expect(deleted?.type).toBe("deleted");
		expect(deleted?.deletions).toBe(1);
	});

	it("diff returns modified type for changed file", async () => {
		writeFileSync(join(projectDir, "m.txt"), "line1\nline2\n");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "m.txt"), "line1\nchanged\n");
		const t2 = await core.capture();
		const diffs = await core.diff({ from: t1!, to: t2! });
		const mod = diffs.find((d) => d.path === "m.txt");
		expect(mod?.type).toBe("modified");
		expect(mod?.additions).toBeGreaterThan(0);
		expect(mod?.deletions).toBeGreaterThan(0);
	});

	it("diff returns empty for same tree", async () => {
		writeFileSync(join(projectDir, "f.txt"), "x");
		const core = makeCore(projectDir, snapDir);
		const t = await core.capture();
		const diffs = await core.diff({ from: t!, to: t! });
		expect(diffs).toEqual([]);
	});

	it("diff marks binary files with binary:true", async () => {
		writeFileSync(join(projectDir, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]));
		const t2 = await core.capture();
		const diffs = await core.diff({ from: t1!, to: t2! });
		const bin = diffs.find((d) => d.path === "img.bin");
		expect(bin?.binary).toBe(true);
	});

	it("restore reverts file to original content", async () => {
		writeFileSync(join(projectDir, "a.txt"), "original\n");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "a.txt"), "modified\n");
		await core.restore({ files: new Map([["a.txt", t1!]]) });
		expect(readFileSync(join(projectDir, "a.txt"), "utf8")).toBe("original\n");
	});

	it("restore deletes file absent in target tree", async () => {
		writeFileSync(join(projectDir, "base.txt"), "base");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "extra.txt"), "extra");
		await core.restore({ files: new Map([["extra.txt", t1!]]) });
		expect(existsSync(join(projectDir, "extra.txt"))).toBe(false);
	});

	it("restore selective: restoring A leaves B untouched", async () => {
		writeFileSync(join(projectDir, "a.txt"), "a-orig");
		writeFileSync(join(projectDir, "b.txt"), "b-orig");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "a.txt"), "a-new");
		writeFileSync(join(projectDir, "b.txt"), "b-new");
		await core.restore({ files: new Map([["a.txt", t1!]]) });
		expect(readFileSync(join(projectDir, "a.txt"), "utf8")).toBe("a-orig");
		expect(readFileSync(join(projectDir, "b.txt"), "utf8")).toBe("b-new");
	});

	it("restore preserves executable bit", async () => {
		const scriptPath = join(projectDir, "script.sh");
		writeFileSync(scriptPath, "#!/bin/sh\necho hi\n");
		chmodSync(scriptPath, 0o755);
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(scriptPath, "#!/bin/sh\necho changed\n");
		chmodSync(scriptPath, 0o644);
		await core.restore({ files: new Map([["script.sh", t1!]]) });
		const mode = statSync(scriptPath).mode;
		expect(mode & 0o111).toBeGreaterThan(0);
	});

	it("restore with empty map is a no-op", async () => {
		writeFileSync(join(projectDir, "f.txt"), "content");
		const core = makeCore(projectDir, snapDir);
		await core.restore({ files: new Map() });
		expect(readFileSync(join(projectDir, "f.txt"), "utf8")).toBe("content");
	});

	it("restore continues other files when one path fails", async () => {
		writeFileSync(join(projectDir, "c.txt"), "old\n");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "c.txt"), "changed\n");
		writeFileSync(join(projectDir, "a"), "file-not-dir\n");
		// a/b will fail because a is a file, not a dir; c.txt should still restore
		await core.restore({
			files: new Map([
				["a/b", t1!],
				["c.txt", t1!],
			]),
		});
		expect(readFileSync(join(projectDir, "c.txt"), "utf8")).toBe("old\n");
	});

	it("storageDir is outside project (no .git inside project)", async () => {
		writeFileSync(join(projectDir, "f.txt"), "x");
		const core = makeCore(projectDir, snapDir);
		await core.capture();
		// No .git directory should appear inside projectDir
		expect(existsSync(join(projectDir, ".git"))).toBe(false);
	});

	it("capture works in subdirectory context", async () => {
		mkdirSync(join(projectDir, "sub", "deep"), { recursive: true });
		writeFileSync(join(projectDir, "sub", "deep", "file.txt"), "deep content");
		const core = makeCore(projectDir, snapDir);
		const t1 = await core.capture();
		writeFileSync(join(projectDir, "sub", "deep", "file.txt"), "changed");
		const t2 = await core.capture();
		const changed = await core.files(t1!, t2!);
		expect(changed).toContain("sub/deep/file.txt");
	});
});

// ---------------------------------------------------------------------------
// Extension mock-API tests
// ---------------------------------------------------------------------------

type EventHandler = (event: unknown, ctx: unknown) => Promise<unknown>;
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void>;

function setupMockExtension(options: Parameters<typeof createSnapshotExtension>[0] = {}) {
	const commands = new Map<string, CommandHandler>();
	const eventHandlers = new Map<string, EventHandler>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const flags = new Map<string, boolean>();
	const mockCwd = mkdtempSync(join(tmpdir(), "pi-snap-ext-"));

	const api = {
		getCwd: () => mockCwd,
		registerFlag: vi.fn((name: string) => {
			flags.set(name, false);
		}),
		registerCommand(name: string, opts: { handler: CommandHandler }) {
			commands.set(name, opts.handler);
		},
		on(event: string, handler: EventHandler) {
			eventHandlers.set(event, handler);
			return () => {};
		},
		appendEntry(customType: string, data?: unknown) {
			entries.push({ customType, data });
		},
		getFlag: vi.fn((name: string) => flags.get(name) ?? false),
	} as unknown as ExtensionAPI;

	const factory: ExtensionFactory = createSnapshotExtension(options);
	factory(api);

	async function triggerEvent(name: string, event: unknown): Promise<unknown> {
		const handler = eventHandlers.get(name);
		if (!handler) return undefined;
		const ctx = {
			cwd: mockCwd,
			hasUI: false,
			ui: { notify: vi.fn(), select: vi.fn(), confirm: vi.fn() },
		} as unknown as ExtensionContext;
		return handler(event, ctx);
	}

	async function runCommand(name: string, args: string, ctxOverride?: Partial<ExtensionContext>): Promise<void> {
		const handler = commands.get(name);
		if (!handler) throw new Error(`Command not registered: ${name}`);
		const ctx = {
			cwd: mockCwd,
			hasUI: false,
			ui: { notify: vi.fn(), select: vi.fn(), confirm: vi.fn() },
			...ctxOverride,
		} as unknown as ExtensionContext;
		await handler(args, ctx);
	}

	function cleanup() {
		if (existsSync(mockCwd)) rmSync(mockCwd, { recursive: true, force: true });
	}

	return { api, entries, commands, eventHandlers, flags, triggerEvent, runCommand, cleanup, mockCwd };
}

describe("createSnapshotExtension", () => {
	it("registers the snapshot flag", () => {
		const { api } = setupMockExtension();
		expect(api.registerFlag).toHaveBeenCalledWith("snapshot", expect.objectContaining({ type: "boolean" }));
	});

	it("flag-off: session_start does not capture (getFlag returns false)", async () => {
		const snap = setupMockExtension({ storageDir: tempDir() });
		writeFileSync(join(snap.mockCwd, "f.txt"), "x");
		await snap.triggerEvent("session_start", { type: "session_start", reason: "startup" });
		expect(snap.entries.filter((e) => e.customType === "snapshot")).toHaveLength(0);
		snap.cleanup();
	});

	it("flag-on via options.enabled: session_start captures snapshot", async () => {
		const storeDir = tempDir();
		const snap = setupMockExtension({ enabled: true, storageDir: storeDir });
		writeFileSync(join(snap.mockCwd, "file.txt"), "content");
		await snap.triggerEvent("session_start", { type: "session_start", reason: "startup" });
		const snapEntries = snap.entries.filter((e) => e.customType === "snapshot");
		expect(snapEntries.length).toBeGreaterThan(0);
		const record = snapEntries[0]!.data as { label: string; treeId: string };
		expect(record.label).toBe("session-start");
		expect(typeof record.treeId).toBe("string");
		snap.cleanup();
		rmSync(storeDir, { recursive: true, force: true });
	});

	it("turn_end appends snapshot entry when enabled", async () => {
		const storeDir = tempDir();
		const snap = setupMockExtension({ enabled: true, storageDir: storeDir });
		const cwd = snap.mockCwd;
		writeFileSync(join(cwd, "f.txt"), "v1");
		await snap.triggerEvent("turn_end", {
			type: "turn_end",
			turnIndex: 0,
			messageEntryId: "msg-001",
			toolResults: [],
			toolResultEntryIds: [],
			message: {},
			entries: [],
			continue: false,
			context: {},
		});
		const snapEntries = snap.entries.filter((e) => e.customType === "snapshot");
		expect(snapEntries.length).toBeGreaterThan(0);
		const record = snapEntries[0]!.data as { label: string };
		expect(record.label).toBe("after-turn-0");
		snap.cleanup();
		rmSync(storeDir, { recursive: true, force: true });
	});

	it("/snapshot command notifies 'no snapshots' when none captured", async () => {
		const snap = setupMockExtension({ storageDir: tempDir() });
		const notifyMock = vi.fn();
		await snap.runCommand("snapshot", "", {
			hasUI: true,
			ui: { notify: notifyMock } as unknown as ExtensionContext["ui"],
		} as Partial<ExtensionContext>);
		expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining("No snapshots"), "info");
		snap.cleanup();
	});

	it("/revert with no snapshots notifies warning", async () => {
		const snap = setupMockExtension({ storageDir: tempDir() });
		const notifyMock = vi.fn();
		await snap.runCommand("revert", "--yes", {
			hasUI: false,
			ui: { notify: notifyMock } as unknown as ExtensionContext["ui"],
		} as Partial<ExtensionContext>);
		expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining("No snapshots"), "warning");
		snap.cleanup();
	});
});

// ---------------------------------------------------------------------------
// Harness integration test
// ---------------------------------------------------------------------------

describe("createSnapshotExtension (harness)", () => {
	let harness: Harness;
	let snapDir: string;

	afterEach(() => {
		harness?.cleanup();
		if (snapDir && existsSync(snapDir)) rmSync(snapDir, { recursive: true, force: true });
	});

	it("turn_end persists snapshot custom entries to sessionManager", async () => {
		snapDir = tempDir();

		harness = await createHarness({
			extensionFactories: [{ factory: createSnapshotExtension({ enabled: true, storageDir: snapDir }) }],
			tools: [
				{
					name: "write",
					label: "write",
					description: "write a file",
					parameters: Type.Object({ path: Type.String(), content: Type.String() }),
					execute: async (_id, input) => {
						await writeFile(join(harness.tempDir, input.path), input.content);
						return { content: [{ type: "text" as const, text: "ok" }], details: undefined };
					},
				},
			],
			initialActiveToolNames: ["write"],
		});

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "a.txt", content: "hello" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const entries = harness.sessionManager.getEntries();
		const snapEntries = entries.filter(
			(e) => e.type === "custom" && (e as { customType?: string }).customType === "snapshot",
		);
		expect(snapEntries.length).toBeGreaterThan(0);
	});
});
