import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

// Upstream 1.8.0 (#12702, 9063e9d1f) stopped guessing a session directory from paths. For
// `SessionManager.open(path)` without a session directory, wherever the file itself is: the exact file
// is kept, the header cwd is kept, and the session directory falls back to the default of that cwd.
// Fleet seam: a checkpoint stub wakes a seat as `pi --session <file>` from the stub's cwd, which is
// neither the directory the transcript lives in nor the transcript's own cwd. The woken seat must keep
// writing to exactly that file, or the wake driver's `--session <session_file>` check and the next
// resume point at a transcript nobody writes.

const tempDirs: string[] = [];
const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function jsonl(...entries: object[]): string {
	return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

function transcriptsUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true })
		.map(String)
		.filter((name) => name.endsWith(".jsonl"));
}

test("a session opened by file from another cwd keeps the exact file and the header cwd", async () => {
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-wake-session-dir-"));
	const transcriptCwd = mkdtempSync(join(tmpdir(), "pi-wake-old-cwd-"));
	tempDirs.push(sessionDir, transcriptCwd);
	const sessionFile = join(sessionDir, "2026-12-02T19-46-37_01a2384b.jsonl");
	writeFileSync(
		sessionFile,
		jsonl({ type: "session", version: 3, id: "01a2384b", timestamp: new Date().toISOString(), cwd: transcriptCwd }),
	);
	const before = statSync(sessionFile);
	// SessionManager.create() names the cwd's default directory without creating it.
	const defaultDir = SessionManager.create(transcriptCwd).getSessionDir();

	// The stub's launch: the file, no session directory, from a cwd that is neither the transcript's
	// directory nor the transcript's own cwd.
	const sessionManager = SessionManager.open(sessionFile);
	expect(sessionManager.getCwd()).toBe(realpathSync(transcriptCwd));
	expect(sessionManager.getCwd()).not.toBe(realpathSync(process.cwd()));

	// The runtime keeps the header cwd and falls back to that cwd's default directory, wherever the
	// file is. Nothing is derived from the file's folder, and opening creates no directory.
	expect(sessionManager.getSessionDir()).toBe(defaultDir);
	expect(defaultDir).not.toBe(sessionDir);
	expect(sessionManager.usesDefaultSessionDir()).toBe(true);
	expect(sessionManager.getCustomSessionDir()).toBeUndefined();
	expect(existsSync(defaultDir)).toBe(false);

	const harness = await createHarness({ sessionManager });
	harnesses.push(harness);
	const seatCwd = harness.tempDir;
	expect(seatCwd).not.toBe(sessionDir);
	expect(seatCwd).not.toBe(transcriptCwd);

	harness.setResponses([fauxAssistantMessage("second turn")]);
	await harness.session.prompt("second turn");

	// Same file (real path and inode) in the same directory: the turn was appended to the one transcript.
	expect(realpathSync(sessionManager.getSessionFile() ?? "")).toBe(realpathSync(sessionFile));
	expect(statSync(sessionFile).ino).toBe(before.ino);
	expect(transcriptsUnder(sessionDir)).toEqual([basename(sessionFile)]);
	const entries = readFileSync(sessionFile, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { type: string; id?: string; cwd?: string });
	expect(entries[0]).toMatchObject({ type: "session", id: "01a2384b", cwd: transcriptCwd });
	expect(entries.map((entry) => entry.type)).toContain("message");

	// Still the header cwd and its default directory after a turn. The turn wrote nowhere else: the
	// default directory was never created, and no transcript appeared under the seat's cwd or under the
	// transcript's own cwd.
	expect(sessionManager.getCwd()).toBe(realpathSync(transcriptCwd));
	expect(sessionManager.getSessionDir()).toBe(defaultDir);
	expect(sessionManager.usesDefaultSessionDir()).toBe(true);
	expect(existsSync(defaultDir)).toBe(false);
	expect(transcriptsUnder(seatCwd)).toEqual([]);
	expect(transcriptsUnder(transcriptCwd)).toEqual([]);
});
