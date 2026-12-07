import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionIndex } from "../../src/core/session-index.ts";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import { SessionWriterCustody } from "../../src/core/session-writer-custody.ts";
import { testFlockPath } from "../flock-fixture.ts";
import { assistantMsg, readSessionFileRoles, userMsg } from "../utilities.ts";

/** True while a manager reads its entries from the index, before any method loads the whole file. */
function isUnloaded(manager: SessionManager): boolean {
	return Reflect.get(manager, "unloaded") !== null;
}

function ids(entries: SessionEntry[]): string[] {
	return entries.map((entry) => entry.id);
}

/**
 * A session with 6 turns, a second branch of one turn on top of the fifth question, a name, and
 * three label changes. 18 entries in the file, 15 on the active branch.
 */
function writeBranchedSession(dir: string): { file: string; id: string } {
	const manager = SessionManager.create(dir, dir);
	for (let turn = 0; turn < 6; turn++) {
		manager.appendMessage(userMsg(`question ${turn}`));
		manager.appendMessage(assistantMsg(`answer ${turn}`));
	}
	const first = manager.getEntries();
	manager.branch(first[8].id);
	manager.appendMessage(userMsg("other question"));
	manager.appendMessage(assistantMsg("other answer"));
	manager.appendSessionInfo("named");
	manager.appendLabelChange(first[2].id, "keep");
	manager.appendLabelChange(first[4].id, "gone");
	manager.appendLabelChange(first[4].id, undefined);
	return { file: manager.getSessionFile()!, id: manager.getSessionId() };
}

/** Walk the active branch from the leaf to the root in pages, as a reader that scrolls back does. */
function scrollBack(manager: SessionManager, pageSize: number): SessionEntry[][] {
	const pages: SessionEntry[][] = [];
	let end: string | null | undefined;
	for (;;) {
		const page = manager.readBranchPage(end, pageSize);
		if (page.length === 0) break;
		pages.push(page);
		end = page[0].parentId;
		if (end === null) break;
	}
	return pages;
}

describe("SessionManager indexed open", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-session-index-open-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("opens a current-version file through its index and builds the sidecar once", () => {
		const { file, id } = writeBranchedSession(tempDir);
		expect(existsSync(`${file}.idx`)).toBe(false);

		const opened = SessionManager.open(file, tempDir);
		expect(existsSync(`${file}.idx`)).toBe(true);
		expect(isUnloaded(opened)).toBe(true);
		expect(opened.getSessionId()).toBe(id);
		expect(opened.getHeader()?.id).toBe(id);
		expect(opened.getEntryCount()).toBe(18);
		expect(opened.getSessionName()).toBe("named");

		const eager = SessionManager.open(file, tempDir);
		const all = eager.getEntries();
		expect(isUnloaded(eager)).toBe(false);
		expect(opened.getLeafId()).toBe(eager.getLeafId());
		expect(opened.getLabel(all[2].id)).toBe("keep");
		expect(opened.getLabel(all[4].id)).toBeUndefined();
		expect(opened.getEntry(all[7].id)).toEqual(all[7]);
		expect(opened.getLeafEntry()).toEqual(eager.getLeafEntry());
		expect(isUnloaded(opened)).toBe(true);

		// Nothing was appended: the second open leaves the sidecar as it is.
		const written = statSync(`${file}.idx`).mtimeMs;
		const before = Date.now();
		while (Date.now() - before < 10) {
			// Wait, so a rewrite would get a later modification time.
		}
		SessionManager.open(file, tempDir);
		expect(statSync(`${file}.idx`).mtimeMs).toBe(written);
	});

	it("reads pages and search hits on demand, with the same results as the loaded session", () => {
		const { file } = writeBranchedSession(tempDir);
		const lazy = SessionManager.open(file, tempDir);
		const eager = SessionManager.open(file, tempDir);
		const branch = eager.getBranch();

		expect(lazy.getBranchIds()).toEqual(ids(branch));
		expect(eager.getBranchIds()).toEqual(ids(branch));
		const pages = scrollBack(lazy, 4);
		// Pages come newest first, as a reader that scrolls back meets them.
		expect(pages.map((page) => page.length)).toEqual([4, 4, 4, 3]);
		expect(scrollBack(eager, 4)).toEqual(pages);
		expect(pages.reverse().flat()).toEqual(branch);
		expect(lazy.readBranchPage(branch[3].id, 100)).toEqual(branch.slice(0, 4));
		expect(() => lazy.readBranchPage("no-such-id", 4)).toThrow("not on the active branch");
		expect(lazy.readBranchPage(null, 4)).toEqual([]);

		const isAnswer = (entry: SessionEntry): boolean =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.content[0].type === "text" &&
			entry.message.content[0].text.startsWith("answer");
		// The search covers every entry of the file, on the branch or not: answer 5 is off it.
		expect(ids(lazy.findEntries(isAnswer, { role: "assistant" }))).toEqual(
			ids(eager.getEntries().filter(isAnswer).reverse()),
		);
		expect(lazy.findEntries(isAnswer, { role: "assistant" })).toEqual(
			eager.findEntries(isAnswer, { role: "assistant" }),
		);
		expect(lazy.findEntries(() => true, { limit: 3 })).toEqual(eager.getEntries().reverse().slice(0, 3));
		expect(lazy.findEntries(() => true, { type: "label" })).toEqual(eager.findEntries(() => true, { type: "label" }));
		expect(isUnloaded(lazy)).toBe(true);

		expect(lazy.getBranch()).toEqual(branch);
		expect(isUnloaded(lazy)).toBe(false);
		expect(lazy.getEntries()).toEqual(eager.getEntries());
		expect(scrollBack(lazy, 4).reverse().flat()).toEqual(branch);
	});

	it("keeps appends and branch moves made before a load in line with the file", () => {
		const { file } = writeBranchedSession(tempDir);
		const all = SessionManager.open(file, tempDir).getEntries();
		const lazy = SessionManager.open(file, tempDir);

		lazy.branch(all[5].id);
		const appended = lazy.appendMessage(userMsg("from the unloaded session"));
		const label = lazy.appendLabelChange(all[1].id, "late");
		const branchIds = [...ids(all.slice(0, 6)), appended, label];
		expect(isUnloaded(lazy)).toBe(true);
		expect(lazy.getEntryCount()).toBe(20);
		expect(lazy.getLeafId()).toBe(label);
		expect(lazy.getBranchIds()).toEqual(branchIds);
		expect(lazy.readBranchPage()).toEqual([...all.slice(0, 6), lazy.getEntry(appended), lazy.getEntry(label)]);
		expect(lazy.getLabel(all[1].id)).toBe("late");
		expect(lazy.getSessionName()).toBe("named");

		expect(lazy.getBranch().map((entry) => entry.id)).toEqual(branchIds);
		expect(isUnloaded(lazy)).toBe(false);
		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.getBranch().map((entry) => entry.id)).toEqual(branchIds);
		expect(reopened.getLeafId()).toBe(label);
		expect(reopened.getLabel(all[1].id)).toBe("late");
		expect(readSessionFileRoles(file).slice(-2)).toEqual(["user", "label"]);
	});

	it("walks the branch once for a whole scroll, not once per page", () => {
		const { file } = writeBranchedSession(tempDir);
		const lazy = SessionManager.open(file, tempDir);
		const branch = SessionManager.open(file, tempDir).getBranch();
		const walks = vi.spyOn(SessionIndex.prototype, "branchIndices");

		// 15 entries on the active branch, in pages of 2: eight pages, one walk.
		const pages = scrollBack(lazy, 2);
		expect(pages.flat()).toHaveLength(15);
		expect(pages.reverse().flat()).toEqual(branch);
		expect(walks.mock.calls.length).toBe(1);

		// A jump that is not the next page reuses the same list.
		const branchIds = lazy.getBranchIds();
		expect(lazy.readBranchPage(branchIds[3], 2)).toEqual(branch.slice(2, 4));
		expect(walks.mock.calls.length).toBe(1);
		expect(isUnloaded(lazy)).toBe(true);
		walks.mockRestore();
	});

	it("rebuilds the branch list when the leaf, the appended entries or the file change", () => {
		const { file } = writeBranchedSession(tempDir);
		const lazy = SessionManager.open(file, tempDir);
		const all = SessionManager.open(file, tempDir).getEntries();

		// A branch move changes the leaf: the list and the pages follow it.
		lazy.branch(all[5].id);
		expect(lazy.getBranchIds()).toEqual(ids(all.slice(0, 6)));
		expect(lazy.readBranchPage()).toEqual(all.slice(0, 6));

		// An append after the move extends the same branch.
		const appended = lazy.appendMessage(userMsg("after the move"));
		const moved = [...all.slice(0, 6), lazy.getEntry(appended)!];
		expect(lazy.getBranchIds()).toEqual(ids(moved));
		expect(lazy.readBranchPage()).toEqual(moved);
		expect(lazy.readBranchPage(appended, 2)).toEqual(moved.slice(-2));

		// A leaf reset empties the branch without loading the file.
		lazy.resetLeaf();
		expect(lazy.getBranchIds()).toEqual([]);
		expect(lazy.readBranchPage()).toEqual([]);
		expect(isUnloaded(lazy)).toBe(true);

		// The next open starts from the leaf the file holds, not from the list this manager cached.
		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.getBranchIds()).toEqual(ids(moved));
		expect(scrollBack(reopened, 4).reverse().flat()).toEqual(moved);
		expect(isUnloaded(reopened)).toBe(true);
	});

	it("leaves no sidecar when the file it belongs to is deleted", () => {
		const { file } = writeBranchedSession(tempDir);
		const opened = SessionManager.open(file, tempDir);
		expect(existsSync(`${file}.idx`)).toBe(true);
		expect(opened.getEntryCount()).toBe(18);

		// What a cancelled switch or a failed import does: delete the transcript, then the sidecar.
		rmSync(file, { force: true });
		SessionIndex.removeSidecar(file);
		expect(readdirSync(tempDir)).toEqual([]);

		// Removing the sidecar of a file that has none, or of another file, deletes nothing else.
		const other = join(tempDir, "other.jsonl");
		writeFileSync(other, "{}\n");
		SessionIndex.removeSidecar(other);
		expect(readdirSync(tempDir)).toEqual(["other.jsonl"]);
	});

	it("forgets an append that could not be written, loaded or not", () => {
		const { file } = writeBranchedSession(tempDir);
		const lazy = SessionManager.open(file, tempDir);
		const leaf = lazy.getLeafId();

		chmodSync(file, 0o444);
		expect(() => lazy.appendMessage(userMsg("lost"))).toThrow();
		expect(lazy.getLeafId()).toBe(leaf);
		expect(lazy.getEntryCount()).toBe(18);
		chmodSync(file, 0o644);

		const kept = lazy.appendMessage(userMsg("kept"));
		expect(lazy.getEntryCount()).toBe(19);
		expect(SessionManager.open(file, tempDir).getLeafId()).toBe(kept);
	});

	it("takes the full path for an old-version file, migrates it, and indexes it on the next open", () => {
		const file = join(tempDir, "old.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n' +
				'{"type":"message","timestamp":"2025-01-01T00:00:02Z","message":{"role":"assistant","content":[{"type":"text","text":"hello"}],"timestamp":2}}\n',
		);

		const migrated = SessionManager.open(file, tempDir);
		expect(isUnloaded(migrated)).toBe(false);
		expect(existsSync(`${file}.idx`)).toBe(false);
		expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0]).version).toBe(3);
		const entries = migrated.getEntries();
		expect(entries).toHaveLength(2);
		expect(entries[1].parentId).toBe(entries[0].id);

		const reopened = SessionManager.open(file, tempDir);
		expect(isUnloaded(reopened)).toBe(true);
		expect(existsSync(`${file}.idx`)).toBe(true);
		expect(reopened.getEntries()).toEqual(entries);
	});

	it("ends an unterminated last line on open, as the loader does", () => {
		const { file } = writeBranchedSession(tempDir);
		const content = readFileSync(file, "utf8");
		writeFileSync(file, content.trimEnd());

		const opened = SessionManager.open(file, tempDir);
		expect(readFileSync(file, "utf8")).toBe(`${content.trimEnd()}\n`);
		expect(isUnloaded(opened)).toBe(true);
		expect(opened.getEntryCount()).toBe(18);
		opened.appendMessage(userMsg("after the repair"));
		expect(readSessionFileRoles(file).slice(-2)).toEqual(["label", "user"]);
	});

	it("extends the sidecar from its last line after another process appended", () => {
		const { file } = writeBranchedSession(tempDir);
		const first = SessionManager.open(file, tempDir);
		const sidecar = statSync(`${file}.idx`).size;
		const last = JSON.parse(readFileSync(file, "utf8").trimEnd().split("\n").at(-1)!);
		appendFileSync(file, `${JSON.stringify({ ...last, id: "appended-by-tool", parentId: last.id })}\n`);

		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.getEntryCount()).toBe(first.getEntryCount() + 1);
		expect(reopened.getLeafId()).toBe("appended-by-tool");
		expect(statSync(`${file}.idx`).size).toBeGreaterThan(sidecar);
	});
});

describe.skipIf(process.platform !== "linux")("SessionManager indexed open under writer custody", () => {
	let tempDir: string;
	const flockPath = testFlockPath();

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-session-index-custody-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function persisted(name: string): { file: string; id: string } {
		const cwd = join(tempDir, name);
		mkdirSync(cwd);
		const manager = SessionManager.create(cwd, join(cwd, "sessions"));
		for (let turn = 0; turn < 3; turn++) {
			manager.appendMessage(userMsg(`question ${turn}`));
			manager.appendMessage(assistantMsg(`answer ${turn}`));
		}
		return { file: manager.getSessionFile()!, id: manager.getSessionId() };
	}

	it("opens through the index, pages and appends without loading the transcript", () => {
		const { file, id } = persisted("seat");
		const eager = SessionManager.open(file, tempDir);
		const branch = eager.getBranch();

		const custody = SessionWriterCustody.acquire(file, flockPath);
		let manager: SessionManager | undefined;
		try {
			manager = SessionManager.openWithWriterCustody(custody, id);
			expect(isUnloaded(manager)).toBe(true);
			expect(manager.getEntryCount()).toBe(6);
			expect(scrollBack(manager, 4).reverse().flat()).toEqual(branch);
			manager.appendMessage(userMsg("more"));
			expect(isUnloaded(manager)).toBe(true);
			expect(manager.readBranchPage()).toEqual([...branch, manager.getLeafEntry()]);
			expect(manager.getBranch()).toEqual([...branch, manager.getLeafEntry()]);
			expect(isUnloaded(manager)).toBe(false);
		} finally {
			custody.release();
		}
		expect(readSessionFileRoles(file)).toHaveLength(8);
	});

	it("rejects a transcript with a malformed line before any entry is read", () => {
		const { file, id } = persisted("repair");
		const content = readFileSync(file, "utf8");
		writeFileSync(file, `${content}not json\n`);

		const custody = SessionWriterCustody.acquire(file, flockPath);
		try {
			expect(() => SessionManager.openWithWriterCustody(custody, id)).toThrow(
				"Transcript requires repair before owned open",
			);
		} finally {
			custody.release();
		}
	});
});
