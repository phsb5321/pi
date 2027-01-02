import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionIndex } from "../src/core/session-index.ts";
import { buildSessionProjection, type SessionEntry, SessionManager } from "../src/core/session-manager.ts";

const MiB = 1024 * 1024;
const TARGET_BYTES = 50 * MiB;

const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-index-"));
	dirs.push(dir);
	return dir;
}

/** Append turns through the real writer until the file holds `bytes`. One turn is a user message and a 2.5 KB answer. */
function grow(manager: SessionManager, bytes: number, turn = 0): number {
	const file = manager.getSessionFile()!;
	// Pi writes the file at the first user message.
	while (!existsSync(file) || statSync(file).size < bytes) {
		manager.appendMessage({ role: "user", content: `question ${turn}`, timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage(`answer ${turn} ${"lorem ipsum ".repeat(200)}`));
		turn++;
	}
	return turn;
}

function loaderEntries(file: string): SessionEntry[] {
	return SessionManager.open(file).getEntries();
}

function ids(entries: SessionEntry[]): string[] {
	return entries.map((entry) => entry.id);
}

describe("session index: offsets and ids beside an append-only transcript", () => {
	it("answers from the index what SessionManager answers from the parsed file", () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, dir);
		const file = manager.getSessionFile()!;
		let turn = grow(manager, 200_000);
		const forkAt = manager.getEntries().at(-4)!.id;
		// A branch: the leaf moves back, later entries get another parent chain.
		manager.branch(forkAt);
		turn = grow(manager, 260_000, turn);
		manager.appendModelChange("faux", "faux-model");
		manager.appendLabelChange(manager.getEntries()[3].id, "keep");
		manager.appendLabelChange(manager.getEntries()[5].id, "gone");
		manager.appendLabelChange(manager.getEntries()[5].id, undefined);
		const expected = loaderEntries(file);

		const index = SessionIndex.build(file);
		expect(index.isSession).toBe(true);
		expect(index.header?.id).toBe(manager.getSessionId());
		expect(index.size).toBe(expected.length);
		expect(index.leafId).toBe(expected.at(-1)!.id);
		expect(ids(index.readAll())).toEqual(ids(expected));
		expect(index.readAll()).toEqual(expected);
		expect(index.readTail(3)).toEqual(expected.slice(-3));
		const leafIndex = index.indexOf(expected.at(-1)!.id);
		expect(index.branchIndices(leafIndex).map((i) => index.idAt(i))).toEqual(ids(manager.getBranch()));
		expect([...index.readLabels()]).toEqual([...labelsOf(manager)]);
		expect(index.readLabels().get(expected[3].id)).toBe("keep");
		expect(index.readLabels().has(expected[5].id)).toBe(false);
		let users = 0;
		let assistants = 0;
		for (let i = 0; i < index.size; i++) {
			expect(index.typeAt(i)).toBe(expected[i].type);
			if (index.isUserMessage(i)) users++;
			if (index.isAssistantMessage(i)) assistants++;
		}
		expect(users).toBe(expected.filter((e) => e.type === "message" && e.message.role === "user").length);
		expect(assistants).toBe(turn);
		expect(index.sidecarBytes).toBe(statSync(`${file}.idx`).size);
		index.close();
	});

	it("invalidates the same-size leaf and rebinds a replaced open file", () => {
		const dir = tempDir();
		const file = join(dir, "leaf.jsonl");
		const fixture = (id: string) =>
			[
				{ type: "session", id: "session", version: 3, cwd: dir },
				{ type: "message", id, parentId: null, message: { role: "user", content: id, timestamp: 1 } },
			]
				.map((entry) => `${JSON.stringify(entry)}\n`)
				.join("");
		writeFileSync(file, fixture("leafA"));
		const stamp = statSync(file).mtime;
		const open = SessionIndex.build(file);
		try {
			writeFileSync(file, fixture("leafB"));
			utimesSync(file, stamp, stamp);
			const reopened = SessionIndex.open(file);
			try {
				expect(reopened.leafId).toBe(SessionManager.open(file, dir).getLeafId());
				expect(reopened.readEntry(0).id).toBe(reopened.leafId);
			} finally {
				reopened.close();
			}
			open.refresh();
			expect(open.leafId).toBe("leafB");
			writeFileSync(`${file}.new`, fixture("leafC"));
			renameSync(`${file}.new`, file);
			open.refresh();
			expect(open.leafId).toBe("leafC");
			expect(open.readAll()).toEqual(loaderEntries(file));
		} finally {
			open.close();
		}
	});

	it("binds the complete prefix, including Unicode ids, and never decodes across revisions", () => {
		const dir = tempDir();
		const file = join(dir, "prefix.jsonl");
		const header = { type: "session", id: "header", version: 3, cwd: dir };
		const line = (id: string, parentId: string | null) => ({ type: "custom", id, parentId, customType: "test" });
		const contents = (id: string) =>
			[header, line("ré", null), line(id, "ré"), line("tail", id)]
				.map((entry) => `${JSON.stringify(entry)}\r\n`)
				.join("");
		writeFileSync(file, contents("before"));
		SessionIndex.build(file).close();
		const index = SessionIndex.open(file);
		try {
			expect(index.idAt(1)).toBe("before");
			const next = `${contents("middle")}${JSON.stringify(line("next", "tail"))}\n`;
			writeFileSync(file, next);
			expect(() => index.readEntry(1)).toThrow(/changed/);
			expect(() => index.readTail(2)).toThrow(/changed/);
			index.refresh();
			expect(index.idAt(1)).toBe("middle");
			expect(index.readAll()).toEqual(loaderEntries(file));
			const corrupted = readFileSync(index.sidecar);
			corrupted[corrupted.indexOf("middle")] ^= 1;
			writeFileSync(index.sidecar, corrupted);
			const rebuilt = SessionIndex.open(file);
			try {
				expect(rebuilt.idAt(1)).toBe("middle");
			} finally {
				rebuilt.close();
			}
			writeFileSync(file, `${JSON.stringify(header)}\n`);
			index.refresh();
			expect(index.leafId).toBeNull();
			appendFileSync(file, `${JSON.stringify(line("new", null))}\n`);
			index.refresh();
			expect(index.leafId).toBe("new");
		} finally {
			index.close();
		}
	});

	it("agrees with the full reader at every branch leaf, before and after compaction", () => {
		const dir = tempDir();
		const file = join(dir, "branches.jsonl");
		const stamp = "2026-12-31T20:00:00.000Z";
		const header = { type: "session", version: 3, id: "fork", parentSession: "original.jsonl", cwd: dir };
		const entries = [
			{ type: "model_change", id: "m", parentId: null, provider: "faux", modelId: "prior" },
			{ type: "thinking_level_change", id: "t", parentId: "m", thinkingLevel: "high" },
			{ type: "message", id: "a", parentId: "t", message: { role: "user", content: "α", timestamp: 1 } },
			{ type: "message", id: "b", parentId: "a", message: { role: "user", content: "β", timestamp: 2 } },
			{ type: "custom", id: "side", parentId: "a", customType: "other" },
			{ type: "compaction", id: "c", parentId: "b", firstKeptEntryId: "b", summary: "summary", tokensBefore: 20 },
			{ type: "context_edit", id: "e", parentId: "c", targetId: "b", replacement: null },
			{ type: "message", id: "r", parentId: "e", message: fauxAssistantMessage("hi") },
			{ type: "compaction", id: "s", parentId: "r", firstKeptEntryId: "s", summary: "all", tokensBefore: 30 },
		];
		writeFileSync(
			file,
			[header, ...entries].map((entry) => `${JSON.stringify({ ...entry, timestamp: stamp })}\n`).join(""),
		);
		const manager = SessionManager.open(file, dir);
		for (const open of [() => SessionIndex.build(file), () => SessionIndex.open(file)]) {
			const index = open();
			try {
				expect(index.header).toEqual(manager.getHeader());
				expect(index.readAll()).toEqual(manager.getEntries());
				for (const { id } of entries) {
					expect(index.readProjection(index.indexOf(id))).toEqual(
						buildSessionProjection(manager.getEntries(), id),
					);
				}
			} finally {
				index.close();
			}
		}
		appendFileSync(file, `${JSON.stringify({ ...entries[5], id: "bad", firstKeptEntryId: "side" })}\n`);
		const invalid = SessionIndex.open(file);
		try {
			expect(() => invalid.readProjection()).toThrow(/anchor/);
		} finally {
			invalid.close();
		}
	});

	it("keeps the canonical parent chain for repeated ids on both cold and cached reads", () => {
		const dir = tempDir();
		const file = join(dir, "cycle.jsonl");
		const rows = [
			{ type: "session", version: 3, id: "session", cwd: dir },
			{ type: "custom", id: "a", parentId: null },
			{ type: "label", id: "b", parentId: "a", targetId: "a", label: "first" },
			{ type: "custom", id: "a", parentId: "b" },
		];
		writeFileSync(file, rows.map((e) => `${JSON.stringify(e)}\n`).join(""));
		const manager = SessionManager.open(file, dir);
		for (let attempt = 0; attempt < 2; attempt++) {
			const index = SessionIndex.open(file);
			try {
				expect(index.branchIndices().map((i) => index.idAt(i))).toEqual(ids(manager.getBranch()));
				expect(index.readAll()).toEqual(manager.getEntries());
				expect(index.readLabels()).toEqual(labelsOf(manager));
			} finally {
				index.close();
			}
		}
	});

	it("rebuilds once when an append reuses an id, including after another append", () => {
		const dir = tempDir();
		const file = join(dir, "growing.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "test", cwd: dir })}\n`);
		const index = SessionIndex.build(file);
		try {
			for (const [id, parentId] of [
				["a", null],
				["b", "a"],
				["a", "b"],
				["end", "a"],
			]) {
				appendFileSync(file, `${JSON.stringify({ id, parentId, type: "custom" })}\n`);
				index.refresh();
				const manager = SessionManager.open(file, dir);
				expect(index.size).toBe(manager.getEntryCount());
				expect(index.readAll()).toEqual(manager.getEntries());
				expect(index.readProjection()).toEqual(manager.buildSessionProjection());
			}
		} finally {
			index.close();
		}
	});

	it("reads a split UTF-8 tail without repairing the writer's bytes and rejects old formats", () => {
		const dir = tempDir();
		const file = join(dir, "pending.jsonl");
		const prefix = [
			{ type: "session", version: 3, id: "test", cwd: dir },
			{ type: "message", id: "a", parentId: null, message: { role: "user", content: "keep", timestamp: 1 } },
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n");
		const next = Buffer.from('\n{"id":"ação","type":"custom","parentId":"a"}\n');
		const split = next.indexOf("ç") + 1;
		writeFileSync(file, prefix);
		const expected = SessionManager.open(file, dir).buildSessionProjection();
		writeFileSync(file, prefix);
		const first = SessionIndex.build(file);
		const second = SessionIndex.open(file);
		try {
			appendFileSync(file, next.subarray(0, split));
			first.refresh();
			expect(first.malformedLines).toBe(1);
			expect(first.readProjection()).toEqual(expected);
			expect(readFileSync(file)).toEqual(Buffer.concat([Buffer.from(prefix), next.subarray(0, split)]));
			expect(() => second.save()).toThrow(/changed/);
			appendFileSync(file, next.subarray(split));
			const legacy = readFileSync(first.sidecar);
			legacy.writeUInt32LE(1, 8);
			writeFileSync(first.sidecar, legacy);
			for (const reader of [second, first]) {
				reader.refresh();
				expect(reader.malformedLines).toBe(0);
				expect(reader.leafId).toBe("ação");
				expect(reader.readAll()).toEqual(loaderEntries(file));
			}
		} finally {
			first.close();
			second.close();
		}
	});

	it("rejects every read after close, including empty reads, before touching a recycled descriptor", () => {
		const dir = tempDir();
		const file = join(dir, "closed.jsonl");
		writeFileSync(file, '{"type":"session","id":"closed","version":3}\n{"type":"custom","id":"a","parentId":null}\n');
		const closed = SessionIndex.open(file);
		closed.close();
		closed.close();
		for (const read of [
			() => closed.readEntry(0),
			() => closed.readAll(),
			() => closed.readTail(0),
			() => closed.readLabels(),
			() => closed.readProjection(),
			() => closed.save(),
			() => closed.refresh(),
		]) {
			expect(read).toThrow(/closed/);
		}
	});

	it("round-trips escaped UTF-16 ids and keeps the following byte offsets intact", () => {
		const dir = tempDir();
		const file = join(dir, "escaped.jsonl");
		const rows = [
			{ type: "session", version: 3, id: "s", cwd: dir },
			{ type: "custom", id: "hi\ud800", parentId: null },
			{ type: "custom", id: "lo\udc00", parentId: "hi\ud800" },
			{ type: "custom", id: "ação", parentId: "lo\udc00" },
		];
		writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
		const expected = loaderEntries(file);
		SessionIndex.build(file).close();
		const cached = SessionIndex.open(file);
		try {
			expect(cached.branchIndices().map((at) => cached.idAt(at))).toEqual(ids(expected));
			expect(cached.readAll()).toEqual(expected);
		} finally {
			cached.close();
		}
	});

	it("matches repaired forward parents and cycles on every leaf after repeated saves", () => {
		const dir = tempDir();
		const file = join(dir, "forward.jsonl");
		const rows = [
			{ type: "session", version: 3, id: "session", cwd: dir },
			{ type: "message", id: "child", parentId: "later", message: { role: "user", content: "first", timestamp: 1 } },
			{ type: "thinking_level_change", id: "later", parentId: null, thinkingLevel: "high" },
			{ type: "custom", id: "x", parentId: "y" },
			{ type: "custom", id: "y", parentId: "x" },
			{ type: "custom", id: "x", parentId: "y" },
		];
		writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
		const entries = loaderEntries(file);
		for (let i = 0; i < 3; i++) {
			const index = SessionIndex.open(file);
			try {
				expect(index.readAll()).toEqual(entries);
				for (const { id } of entries)
					expect(index.readProjection(index.indexOf(id))).toEqual(buildSessionProjection(entries, id));
				index.save();
			} finally {
				index.close();
			}
		}
	});

	it("extends a sidecar from its last line after an append, and rebuilds it when it is wrong", () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, dir);
		const file = manager.getSessionFile()!;
		let turn = grow(manager, 100_000);
		const first = SessionIndex.build(file);
		const sidecarEntries = first.size;
		first.close();

		// A writer stopped inside a line. The index covers the file up to that open tail and
		// reads the broken line again on the next pass, as the loader skips it.
		const cut = JSON.stringify(manager.getEntries().at(-1)).slice(0, 40);
		appendFileSync(file, cut);
		const partial = SessionIndex.open(file);
		expect(partial.size).toBe(turn * 2);
		expect(partial.indexedBytes).toBe(statSync(file).size);
		expect(partial.malformedLines).toBe(1);
		partial.close();

		// The loader's repair, then more turns.
		appendFileSync(file, "\n");
		turn = grow(manager, 140_000, turn);
		const grown = SessionIndex.open(file);
		expect(grown.indexedBytes).toBe(statSync(file).size);
		expect(ids(grown.readAll())).toEqual(ids(loaderEntries(file)));
		expect(grown.size).toBeGreaterThan(sidecarEntries);
		expect(grown.malformedLines).toBe(1);
		grown.close();

		writeFileSync(`${file}.idx`, "not an index");
		const rebuilt = SessionIndex.open(file);
		expect(rebuilt.size).toBeGreaterThan(0);
		expect(ids(rebuilt.readAll())).toEqual(ids(loaderEntries(file)));
		rebuilt.close();
	});

	it("reads a file that is not a session as empty, and skips blank and bad lines like the loader", () => {
		const dir = tempDir();
		const notSession = join(dir, "not-session.jsonl");
		const header = JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "", cwd: dir });
		const entry = (n: number) =>
			JSON.stringify({ type: "label", id: `l${n}`, parentId: null, timestamp: "", targetId: "x" });
		writeFileSync(notSession, `${entry(0)}\n${header}\n`);
		const empty = SessionIndex.open(notSession, { write: false });
		expect(empty.isSession).toBe(false);
		expect(empty.size).toBe(0);
		empty.close();

		const gappy = join(dir, "gappy.jsonl");
		writeFileSync(gappy, `\n${"not json"}\n${header}\n\n${entry(1)}\n   \n${entry(2)}\n`);
		const index = SessionIndex.build(gappy);
		expect(index.malformedLines).toBe(1);
		expect(ids(index.readAll())).toEqual(["l1", "l2"]);
		index.close();
	});

	it("opens a 50 MB synthetic session with less retained memory than SessionManager", { timeout: 240_000 }, () => {
		const dir = tempDir();
		const manager = SessionManager.create(dir, dir);
		const file = manager.getSessionFile()!;
		grow(manager, TARGET_BYTES);
		const bytes = statSync(file).size;
		expect(bytes).toBeGreaterThanOrEqual(TARGET_BYTES);

		const buildStarted = performance.now();
		const built = SessionIndex.build(file);
		const buildMs = performance.now() - buildStarted;
		const idxBytes = built.sidecarBytes;
		const entries = built.size;
		built.close();
		expect(idxBytes).toBe(statSync(`${file}.idx`).size);
		expect(idxBytes).toBeLessThan(bytes / 10);

		const current = measure("current", file);
		const indexed = measure("indexed", file);
		const result = {
			generated: new Date().toISOString(),
			node: process.version,
			transcript_bytes: bytes,
			entries,
			current: { open_ms: current.open_ms, pss_mib: current.pss_mib },
			indexed: { open_ms: indexed.open_ms, pss_mib: indexed.pss_mib, idx_bytes: idxBytes },
			heap_mib: { current: current.heap_mib, indexed: indexed.heap_mib },
			build_ms: Number(buildMs.toFixed(1)),
			tail: {
				entries: indexed.tail_entries,
				read_ms: indexed.tail_ms,
				heap_mib: indexed.tail_heap_mib,
			},
			arms: { current, indexed },
		};
		const out = process.env.PI_SESSION_INDEX_MEASURE ?? join(dir, "measure.json");
		writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
		console.log(`MEASURE ${out} ${JSON.stringify(result)}`);

		expect(indexed.pss_mib).toBeLessThan(current.pss_mib);
		expect(indexed.heap_mib).toBeLessThan(current.heap_mib / 4);
		expect(indexed.open_ms).toBeLessThan(current.open_ms);
	});
});

function labelsOf(manager: SessionManager): Map<string, string> {
	const labels = new Map<string, string>();
	for (const entry of manager.getEntries()) {
		if (entry.type !== "label") continue;
		if (entry.label) labels.set(entry.targetId, entry.label);
		else labels.delete(entry.targetId);
	}
	return labels;
}

interface Arm {
	arm: "current" | "indexed";
	open_ms: number;
	pss_mib: number;
	heap_mib: number;
	tail_entries: number;
	tail_ms: number;
	tail_heap_mib: number | undefined;
}

/** Run one arm in a fresh node process so each starts from the same clean heap. */
function measure(arm: "current" | "indexed", file: string): Arm {
	const resolver = fileURLToPath(new URL("../src/experimental/source-resolver.ts", import.meta.url));
	const script = fileURLToPath(new URL("./session-index-arm.ts", import.meta.url));
	const run = spawnSync(process.execPath, ["--expose-gc", "--import", resolver, script, arm, file], {
		encoding: "utf8",
		env: { ...process.env, PI_OFFLINE: "1" },
		maxBuffer: 16 * MiB,
	});
	expect(run.status, run.stderr).toBe(0);
	const line = run.stdout.trim().split("\n").at(-1)!;
	return JSON.parse(line) as Arm;
}
