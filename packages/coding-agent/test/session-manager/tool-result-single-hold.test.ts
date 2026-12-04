import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildSessionContext,
	type FileEntry,
	parseSessionEntries,
	type SessionEntry,
	SessionManager,
} from "../../src/core/session-manager.ts";

const LARGE_TOOL_TEXT = 1024;

/** A synthetic v3 session of about `targetBytes`: user, assistant tool call, ~6 KB tool result, reply. */
function writeSyntheticSession(file: string, cwd: string, targetBytes: number): void {
	const lines: string[] = [];
	let size = 0;
	let parentId: string | null = null;
	let n = 0;
	const put = (entry: object) => {
		const line = `${JSON.stringify(entry)}\n`;
		lines.push(line);
		size += Buffer.byteLength(line);
	};
	const entry = (type: string, fields: object) => {
		n++;
		const id = n.toString(16).padStart(8, "0");
		put({ type, id, parentId, timestamp: new Date(1_796_000_000_000 + n * 1000).toISOString(), ...fields });
		parentId = id;
	};
	put({ type: "session", version: 3, id: "single-hold", timestamp: new Date(0).toISOString(), cwd });
	for (let turn = 0; size < targetBytes; turn++) {
		const call = `call_${turn}`;
		entry("message", { message: { role: "user", content: [{ type: "text", text: `turn ${turn} please` }] } });
		entry("message", {
			message: {
				role: "assistant",
				provider: "synthetic",
				model: "synthetic",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: call, name: "bash", arguments: { command: `echo ${turn}` } }],
			},
		});
		// Multi-byte characters and escaped newlines: byte offsets differ from string offsets.
		const body = `out ${turn} é → ✓\n`.repeat(400);
		entry("message", {
			message: {
				role: "toolResult",
				toolCallId: call,
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: body }],
			},
		});
		entry("message", {
			message: {
				role: "assistant",
				provider: "synthetic",
				model: "synthetic",
				stopReason: "stop",
				content: [{ type: "text", text: `done ${turn}` }],
			},
		});
	}
	writeFileSync(file, lines.join(""));
}

/** Large tool-result strings the entries hold as plain data (read without invoking accessors). */
function residentToolText(entries: SessionEntry[]): { resident: number; large: number } {
	let resident = 0;
	let large = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		for (const part of entry.message.content) {
			const descriptor = Object.getOwnPropertyDescriptor(part, "text");
			if (part.type !== "text" || part.text.length < LARGE_TOOL_TEXT) continue;
			large++;
			if (descriptor && "value" in descriptor) resident++;
		}
	}
	return { resident, large };
}

describe("SessionManager single hold of tool-result text", () => {
	let dir: string;
	let file: string;
	let reference: FileEntry[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "single-hold-"));
		file = join(dir, "synthetic-10mb.jsonl");
		writeSyntheticSession(file, dir, 10 * 1024 * 1024);
		reference = parseSessionEntries(readFileSync(file, "utf8"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("keeps large tool-result text on disk after open and reads it back exactly (10 MB synthetic)", () => {
		const session = SessionManager.open(file);
		const entries = session.getEntries();

		const { resident, large } = residentToolText(entries);
		expect(large).toBeGreaterThan(1000);
		expect(resident).toBe(0);

		// Byte-exact readback: the entries and the model context equal an eager parse.
		expect(JSON.stringify(entries)).toBe(JSON.stringify(reference.slice(1)));
		const eager = buildSessionContext(reference.slice(1) as SessionEntry[]);
		expect(JSON.stringify(session.buildSessionContext())).toBe(JSON.stringify(eager));
	});

	it("lets callers overwrite a lazily held text", () => {
		const session = SessionManager.open(file);
		const toolEntry = session
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		if (toolEntry?.type !== "message" || toolEntry.message.role !== "toolResult") throw new Error("no tool result");
		const part = toolEntry.message.content[0];
		if (part.type !== "text") throw new Error("not text");
		part.text = "replaced";
		expect(part.text).toBe("replaced");
		expect(JSON.parse(JSON.stringify(part)).text).toBe("replaced");
	});

	it("branches into a new file with the full tool-result text", () => {
		const session = SessionManager.open(file);
		const leafId = session.getLeafId();
		if (!leafId) throw new Error("no leaf");
		const branched = session.createBranchedSession(leafId);
		if (!branched) throw new Error("no branch file");
		const written = parseSessionEntries(readFileSync(branched, "utf8"));
		expect(JSON.stringify(written.slice(1))).toBe(JSON.stringify(reference.slice(1)));
	});
});
