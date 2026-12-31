/**
 * An entry id that stands twice in a session file.
 *
 * Problem: `a`, `b` (parent `a`), `a` (parent `b`). A lookup by id finds the last `a`, so the walk from the leaf went
 * `a`, `b`, `a`, `b` until the process was out of memory. Tool call ids are something else: they may repeat.
 */
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectEntriesForBranchSummary } from "../../../src/core/compaction/branch-summarization.ts";
import {
	buildSessionContext,
	type FileEntry,
	migrateSessionEntries,
	type SessionEntry,
	SessionManager,
	type SessionTreeNode,
} from "../../../src/core/session-manager.ts";
import { SessionLru } from "../../../src/core/shared-session-lru.ts";
import { TreeSelectorComponent } from "../../../src/modes/interactive/components/tree-selector.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

/** A user message whose text says which line of the file it is. */
function line(id: string, parentId: string | null, text: string): SessionEntry {
	const message = { role: "user" as const, content: text, timestamp: 1 };
	return { type: "message", id, parentId, timestamp: TIMESTAMP, message };
}

/** `count` messages in a row: `e0`, `e1` and so on, with the texts `0`, `1` and so on. */
function row(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, i) => line(`e${i}`, i === 0 ? null : `e${i - 1}`, `${i}`));
}

function numbers(from: number, to: number): string[] {
	return Array.from({ length: to - from }, (_, i) => `${from + i}`);
}

function texts(entries: readonly SessionEntry[]): string[] {
	return entries.map((entry) => (entry.type === "message" ? getMessageText(entry.message) : entry.type));
}

/** Every node that somebody meets who goes through the tree, as `/tree` does. */
function nodes(roots: readonly SessionTreeNode[]): SessionTreeNode[] {
	const found: SessionTreeNode[] = [];
	const open = [...roots];
	for (let node = open.pop(); node; node = open.pop()) {
		found.push(node);
		open.push(...node.children);
	}
	return found;
}

describe("regression: an entry id that stands twice in a session file", () => {
	let dir: string;
	const harnesses: Harness[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-reused-ids-"));
		// Every walk along the parents reads `parentId`. One that does not end throws here instead of filling the memory.
		const parse = JSON.parse;
		let reads = 0;
		vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
			const value = parse(text, reviver);
			if (value?.parentId === undefined) return value;
			let parentId: string | null = value.parentId;
			return Object.defineProperty(value, "parentId", {
				enumerable: true,
				get() {
					if (++reads > 100_000) throw new Error("a walk along the parents does not end");
					return parentId;
				},
				set(next: string | null) {
					parentId = next;
				},
			});
		});
	});

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	function write(entries: readonly SessionEntry[], name = "session"): string {
		const file = join(dir, `${name}.jsonl`);
		const header = { type: "session", version: 3, id: name, timestamp: TIMESTAMP, cwd: dir };
		writeFileSync(file, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	}

	it("ends at the root and keeps every entry of the branch", () => {
		const session = SessionManager.open(write([line("a", null, "1"), line("b", "a", "2"), line("a", "b", "3")]));

		expect(session.buildSessionContext().messages.map(getMessageText)).toEqual(["1", "2", "3"]);
		expect(texts(session.getBranch())).toEqual(["1", "2", "3"]);
		expect(texts(nodes(session.getTree()).map((node) => node.entry))).toEqual(["1", "2", "3"]);
		expect(session.getEntryCount()).toBe(3);
		expect(new Set(session.getEntries().map((entry) => entry.id)).size).toBe(3);
		// The last line keeps its id: a cold hosted session reads the leaf from the file.
		expect(session.getLeafId()).toBe("a");
	});

	it("loses nothing that stands above the first use of the id", () => {
		const entries = row(400);
		entries[300].id = "e100";
		entries[301].parentId = "e100";
		const session = SessionManager.open(write(entries));

		expect(session.buildSessionContext().messages.map(getMessageText)).toEqual(numbers(0, 400));
		expect(nodes(session.getTree())).toHaveLength(400);
	});

	it("gives every entry a name that no other one has", () => {
		// `x` three times, and `x-1` is in the file already: a fork of such a session keeps the names it was given.
		const session = SessionManager.open(
			write([line("x", null, "1"), line("x-1", "x", "2"), line("x", "x-1", "3"), line("x", "x", "4")]),
		);

		expect(session.getEntries().map((entry) => entry.id)).toEqual(["x-2", "x-1", "x-3", "x"]);
		expect(texts(session.getBranch())).toEqual(["1", "2", "3", "4"]);
	});

	it("follows each parent to the entry that it was written for", () => {
		// Two branches from `root`, both with an entry `x`. The first branch must not show the second one's.
		const session = SessionManager.open(
			write([
				line("root", null, "root"),
				line("x", "root", "first"),
				line("y", "x", "after first"),
				line("x", "root", "second"),
				line("z", "x", "after second"),
			]),
		);

		expect(texts(session.getBranch("y"))).toEqual(["root", "first", "after first"]);
		expect(texts(session.getBranch("z"))).toEqual(["root", "second", "after second"]);
		expect(texts(collectEntriesForBranchSummary(session, "y", "z").entries)).toEqual(["first", "after first"]);
	});

	it("moves labels, context edits and the kept range of a compaction along with their entry", () => {
		const base = { timestamp: TIMESTAMP };
		const session = SessionManager.open(
			write([
				line("a", null, "dropped"),
				line("k", "a", "kept"),
				line("s", "k", "secret"),
				{ ...base, type: "label", id: "l", parentId: "s", targetId: "k", label: "here" },
				{ ...base, type: "context_edit", id: "c", parentId: "l", targetId: "s", replacement: null },
				{
					...base,
					type: "compaction",
					id: "p",
					parentId: "c",
					summary: "sum",
					firstKeptEntryId: "k",
					tokensBefore: 9,
				},
				line("k", "p", "again k"),
				line("s", "k", "again s"),
			]),
		);

		const { messages } = session.buildSessionContext();
		expect(messages[0]).toMatchObject({ role: "compactionSummary", summary: "sum" });
		expect(messages.slice(1).map(getMessageText)).toEqual(["kept", "again k", "again s"]);
		expect(
			nodes(session.getTree())
				.filter((node) => node.label)
				.map((node) => texts([node.entry])[0]),
		).toEqual(["kept"]);
	});

	it("keeps nothing before a compaction that names itself, also when its id stands above", () => {
		const session = SessionManager.open(
			write([
				line("p", null, "summarized"),
				{
					type: "compaction",
					id: "p",
					parentId: "p",
					timestamp: TIMESTAMP,
					summary: "sum",
					firstKeptEntryId: "p",
					tokensBefore: 9,
				},
				line("q", "p", "after"),
			]),
		);

		expect(session.buildSessionContext().messages).toMatchObject([
			{ role: "compactionSummary", summary: "sum" },
			{ role: "user", content: "after" },
		]);
	});

	it("shows lines that stand twice once each, instead of twice for every level above", () => {
		const session = SessionManager.open(write([...row(12), ...row(12)]));

		expect(session.buildSessionContext().messages.map(getMessageText)).toEqual(numbers(0, 12));
		expect(nodes(session.getTree())).toHaveLength(24);
	});

	it("ends in files that pi does not write: an entry under itself, a parent below its child", () => {
		const own = SessionManager.open(write([line("a", "a", "1"), line("b", "a", "2")], "own"));
		expect(texts(own.getBranch())).toEqual(["1", "2"]);

		const circle = SessionManager.open(
			write([line("x", "y", "1"), line("y", "z", "2"), line("z", "y", "3")], "circle"),
		);
		expect(texts(circle.getBranch("x"))).toEqual(["2", "1"]);
		expect(texts(circle.getBranch("z"))).toEqual(["2", "3"]);

		// Lines in another order, but every id once: the same branch as before.
		const swapped = SessionManager.open(
			write([line("b", "a", "2"), line("a", null, "1"), line("c", "b", "3")], "swapped"),
		);
		expect(texts(swapped.getBranch())).toEqual(["1", "2", "3"]);
	});

	it("lets /tree select, fold and leave such a session", () => {
		initTheme("dark");
		const session = SessionManager.open(write([line("a", null, "1"), line("b", "a", "2"), line("a", "b", "3")]));
		// Before the tree, which reads no `parentId` while it sorts: a circle fails here and does not hang.
		expect(session.getBranch()).toHaveLength(3);
		const selected: string[] = [];
		const selector = new TreeSelectorComponent(
			session.getTree(),
			session.getLeafId(),
			40,
			(id) => selected.push(id),
			() => {},
		);
		expect(selector.render(80).filter((text) => /user: \d/.test(stripVTControlCharacters(text)))).toHaveLength(3);
		selector.handleInput("\r");
		expect(selected).toEqual(["a"]);
	});

	it("goes on after a prompt, and reads the same again from the file", async () => {
		const file = write([line("a", null, "1"), line("b", "a", "2"), line("a", "b", "3")]);
		const before = readFileSync(file, "utf8");
		const harness = await createHarness({ sessionManager: SessionManager.open(file) });
		harnesses.push(harness);
		let sent: string[] = [];
		harness.setResponses([
			(context) => {
				sent = context.messages.filter((message) => message.role === "user").map(getMessageText);
				return fauxAssistantMessage("answer");
			},
		]);

		await harness.session.prompt("4");

		expect(sent).toEqual(["1", "2", "3", "4"]);
		expect(harness.faux.state.callCount).toBe(1);
		// Only new lines were added, and the first of them names the leaf by the id that the file has.
		const after = readFileSync(file, "utf8");
		expect(after.startsWith(before)).toBe(true);
		expect(after.slice(before.length)).toMatch(/^\{[^\n]*"parentId":"a"/);
		const again = SessionManager.open(file);
		expect(again.buildSessionContext()).toEqual(harness.sessionManager.buildSessionContext());

		// A branch from the older entry with the id is found again, too.
		const older = again.getBranch()[0];
		again.branch(older.id);
		again.appendMessage({ role: "user", content: "other", timestamp: 1 });
		expect(SessionManager.open(file).buildSessionContext().messages.map(getMessageText)).toEqual(["1", "other"]);
	});

	it("shows a cold hosted session, which reads the end of the file by itself", async () => {
		const file = write([line("a", null, "1"), line("b", "a", "2"), line("a", "b", "3")]);
		const lru = new SessionLru({ maxLive: 1, load: () => Promise.reject(new Error("must stay cold")) });
		const cold = await lru.open(file)({
			clientId: "pane",
			cwd: dir,
			env: {},
			spawnHook: (spawn) => spawn,
			requestUI: () => Promise.reject(new Error("nobody asks")),
		});

		expect(cold.messages.map(getMessageText)).toEqual(["1", "2", "3"]);
		await cold.dispose();
	});

	it("ends for a caller's own list, too", () => {
		const entries = [line("a", null, "1"), line("b", "a", "2"), line("a", "b", "3")];
		const parsed: SessionEntry[] = entries.map((entry) => JSON.parse(JSON.stringify(entry)));

		expect(buildSessionContext(parsed).messages.map(getMessageText)).toEqual(["2", "3"]);
	});

	it("gives each entry of a version 1 file an id of its own", () => {
		const uuids = ["aaaaaaaa", "bbbbbbbb", "aaaaaaaa", "cccccccc"].map(
			(start) => `${start}-0000-4000-8000-000000000000`,
		);
		vi.spyOn(crypto, "randomUUID").mockImplementation(() => uuids.shift() as ReturnType<typeof crypto.randomUUID>);
		syncBuiltinESMExports();
		try {
			const entries = [{ type: "session", id: "v1", timestamp: TIMESTAMP, cwd: dir }, ...row(3)] as FileEntry[];
			migrateSessionEntries(entries);
			expect(entries.slice(1).map((entry) => entry.id)).toEqual(["aaaaaaaa", "bbbbbbbb", "cccccccc"]);
		} finally {
			vi.mocked(crypto.randomUUID).mockRestore();
			syncBuiltinESMExports();
		}
	});

	it("leaves repeated tool call ids alone: they belong to their own answer", async () => {
		const runs: number[] = [];
		const harness = await createHarness({
			sessionManager: SessionManager.create(dir, join(dir, "tools")),
			tools: [
				{
					name: "note",
					label: "note",
					description: "Return the number",
					parameters: Type.Object({ n: Type.Number() }),
					execute: async (_id, { n }: { n: number }) => {
						runs.push(n);
						return { content: [{ type: "text", text: `result ${n}` }], details: {} };
					},
				},
			],
		});
		harnesses.push(harness);
		const call = (n: number) => fauxToolCall("note", { n }, { id: "call_1" });
		harness.setResponses([
			fauxAssistantMessage([call(1), call(2)], { stopReason: "toolUse" }),
			fauxAssistantMessage([call(3)], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(runs).toEqual([1, 2, 3]);
		expect(harness.faux.state.callCount).toBe(3);
		const results = (session: SessionManager) =>
			session.buildSessionContext().messages.filter((message) => message.role === "toolResult");
		const file = harness.sessionManager.getSessionFile()!;
		for (const session of [harness.sessionManager, SessionManager.open(file)]) {
			expect(results(session).map(getMessageText)).toEqual(["result 1", "result 2", "result 3"]);
			expect(results(session).map((message) => message.toolCallId)).toEqual(["call_1", "call_1", "call_1"]);
		}
	});
});
