import { describe, expect, it } from "vitest";
import createDefaultExtension, {
	createTranscriptSearchExtension,
	parseSessionJsonl,
	redactSecrets,
	searchEntries,
	type TranscriptEntry,
} from "../src/extensions/transcript-search/index.ts";

function jsonlLine(role: string, text: string, extra: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: "message",
		timestamp: "2025-11-20T23:33:01.550Z",
		message: { role, content: [{ type: "text", text }] },
		...extra,
	});
}

function entry(line: number, role: string, text: string): TranscriptEntry {
	return { line, lineNumber: line, role, text, timestamp: `2025-01-01T00:00:0${line % 10}Z` };
}

function makePiMock() {
	const tools: Array<Record<string, unknown>> = [];
	const events: string[] = [];
	const flags: Array<{ name: string; options: Record<string, unknown> }> = [];
	return {
		tools,
		events,
		flags,
		pi: {
			registerTool: (def: Record<string, unknown>) => {
				tools.push(def);
			},
			registerFlag: (name: string, options: Record<string, unknown>) => {
				flags.push({ name, options });
			},
			on: (event: string) => {
				events.push(event);
				return () => {};
			},
		},
	};
}

const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const SK_KEY = "sk-abcdefghijklmnopqrstuvwxyz123456";
const GH_KEY = "ghp_abcdefghijklmnopqrstuvwxyz123456";

describe("parseSessionJsonl", () => {
	it("parses v3 message lines with text content blocks", () => {
		const text = [jsonlLine("user", "hello world"), jsonlLine("assistant", "hi there")].join("\n");
		const parsed = parseSessionJsonl(text);
		expect(parsed).toHaveLength(2);
		expect(parsed[0]).toMatchObject({ line: 1, lineNumber: 1, role: "user", text: "hello world" });
		expect(parsed[1]).toMatchObject({ role: "assistant", text: "hi there" });
	});

	it("tracks physical line numbers across skipped lines", () => {
		const text = [JSON.stringify({ type: "session", version: 3 }), "", jsonlLine("user", "third line")].join("\n");
		const parsed = parseSessionJsonl(text);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.line).toBe(3);
	});

	it("skips malformed JSON lines without throwing", () => {
		const text = ["{not json", '{"type":"message"', jsonlLine("user", "valid")].join("\n");
		expect(parseSessionJsonl(text)).toHaveLength(1);
	});

	it("skips non-message entry types such as compaction and labels", () => {
		const text = [
			JSON.stringify({ type: "compaction", summary: "summary text" }),
			JSON.stringify({ type: "custom_message", content: "custom" }),
			jsonlLine("user", "real message"),
		].join("\n");
		const parsed = parseSessionJsonl(text);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.text).toBe("real message");
	});

	it("supports string message content and joins array text blocks", () => {
		const stringLine = JSON.stringify({ type: "message", message: { role: "user", content: "plain string" } });
		const mixed = JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "first" },
					{ type: "thinking", thinking: "hidden" },
					{ type: "text", text: "second" },
				],
			},
		});
		const parsed = parseSessionJsonl([stringLine, mixed].join("\n"));
		expect(parsed.map((p) => p.text)).toEqual(["plain string", "first\nsecond"]);
	});

	it("skips messages without extractable text content and handles CRLF/empty input", () => {
		const empty = JSON.stringify({ type: "message", message: { role: "assistant", content: [] } });
		expect(parseSessionJsonl("")).toEqual([]);
		expect(parseSessionJsonl(`\r\n${empty}\r\n${jsonlLine("user", "crlf ok")}\r\n`)).toHaveLength(1);
	});

	it("preserves message timestamps from the envelope", () => {
		const parsed = parseSessionJsonl(jsonlLine("user", "ts check"));
		expect(parsed[0]?.timestamp).toBe("2025-11-20T23:33:01.550Z");
	});
});

describe("redactSecrets", () => {
	it("masks AWS access key IDs", () => {
		const out = redactSecrets(`key=${AWS_KEY} end`);
		expect(out).not.toContain(AWS_KEY);
		expect(out).toContain("[REDACTED]");
	});

	it("masks OpenAI-style sk- tokens of 20+ characters", () => {
		const out = redactSecrets(`token ${SK_KEY}`);
		expect(out).not.toContain(SK_KEY);
		expect(out).toContain("[REDACTED]");
	});

	it("masks GitHub personal access tokens ghp_", () => {
		const out = redactSecrets(GH_KEY);
		expect(out).toBe("[REDACTED]");
	});

	it("masks Bearer authorization tokens", () => {
		const out = redactSecrets("Authorization: Bearer abc.def-123_456==");
		expect(out).toBe("Authorization: Bearer [REDACTED]");
	});

	it("masks multiple secrets in one string and leaves normal text intact", () => {
		const out = redactSecrets(`a ${AWS_KEY} b ${GH_KEY} normal words`);
		expect(out).not.toContain(AWS_KEY);
		expect(out).not.toContain(GH_KEY);
		expect(out).toContain("normal words");
	});

	it("does not mask short non-secret strings like sk-short", () => {
		expect(redactSecrets("sk-short is fine")).toBe("sk-short is fine");
	});
});

describe("searchEntries", () => {
	const corpus: TranscriptEntry[] = [
		entry(1, "user", "typescript compiler error in project"),
		entry(2, "assistant", "typescript typescript typescript project"),
		entry(3, "assistant", "unrelated cooking recipe with pasta"),
		entry(4, "toolResult", `tool output with token ${SK_KEY}`),
	];

	it("finds matching entries case-insensitively by default", () => {
		const results = searchEntries(corpus, "TYPESCRIPT");
		expect(results).toHaveLength(2);
		expect(results.map((r) => r.line).sort()).toEqual([1, 2]);
	});

	it("honors caseSensitive: true", () => {
		expect(searchEntries(corpus, "TYPESCRIPT", { caseSensitive: true })).toHaveLength(0);
		expect(searchEntries(corpus, "typescript", { caseSensitive: true })).toHaveLength(2);
	});

	it("filters by role when role option is provided", () => {
		const results = searchEntries(corpus, "typescript", { role: "user" });
		expect(results).toHaveLength(1);
		expect(results[0]?.role).toBe("user");
	});

	it("ranks entries with higher term frequency and stronger score higher", () => {
		const results = searchEntries(corpus, "typescript");
		expect(results[0]?.line).toBe(2);
		expect(results[0]?.score ?? 0).toBeGreaterThan(results[1]?.score ?? 0);
	});

	it("respects maxResults limit and returns empty for empty or blank queries", () => {
		expect(searchEntries(corpus, "typescript", { maxResults: 1 })).toHaveLength(1);
		expect(searchEntries(corpus, "   ")).toEqual([]);
	});

	it("returns 1-based line number, role, timestamp, snippet, and numeric score", () => {
		const [hit] = searchEntries(corpus, "recipe");
		expect(hit).toMatchObject({ line: 3, lineNumber: 3, role: "assistant" });
		expect(hit?.timestamp).toBeTypeOf("string");
		expect(hit?.snippet).toContain("recipe");
		expect(hit?.score).toBeGreaterThan(0);
	});

	it("extracts snippets of ±80 chars around the match with ellipses", () => {
		const longText = `${"a".repeat(300)} needle ${"b".repeat(300)}`;
		const [hit] = searchEntries([entry(7, "user", longText)], "needle");
		expect(hit?.snippet).toContain("needle");
		expect(hit?.snippet.startsWith("…")).toBe(true);
		expect(hit?.snippet.endsWith("…")).toBe(true);
		expect((hit?.snippet.length ?? 0) < 200).toBe(true);
	});

	it("redacts secrets inside returned snippets", () => {
		const [hit] = searchEntries(corpus, "tool output");
		expect(hit?.snippet).not.toContain(SK_KEY);
		expect(hit?.snippet).toContain("[REDACTED]");
	});
});

describe("transcript-search extension", () => {
	it("registers search_session_history with defaultActive false and session_before_unload hook", () => {
		const mock = makePiMock();
		createTranscriptSearchExtension()(mock.pi as never);
		expect(mock.tools).toHaveLength(1);
		expect(mock.tools[0]?.name).toBe("search_session_history");
		expect(mock.tools[0]?.defaultActive).toBe(false);
		expect(mock.events).toContain("session_before_unload");
	});

	it("registers via default export without crashing on minimal pi mocks lacking on", () => {
		const registered: string[] = [];
		const minimal = { registerTool: (t: { name: string }) => registered.push(t.name) };
		expect(() => (createDefaultExtension as (pi: unknown) => void)(minimal)).not.toThrow();
		expect(registered).toEqual(["search_session_history"]);
	});

	it("executes search_session_history using an injected reader on the explicit path param", async () => {
		const mock = makePiMock();
		const seenPaths: string[] = [];
		const reader = async (path: string) => {
			seenPaths.push(path);
			return [jsonlLine("user", "needle in transcript"), jsonlLine("assistant", "other")].join("\n");
		};
		createTranscriptSearchExtension({ readFile: reader })(mock.pi as never);
		const tool = mock.tools[0] as {
			execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: { count: number } }>;
		};
		const result = await tool.execute(
			"tc1",
			{ path: "/tmp/example-session.jsonl", query: "needle" },
			undefined,
			undefined,
			{},
		);
		expect(seenPaths).toEqual(["/tmp/example-session.jsonl"]);
		expect(result.details.count).toBe(1);
		expect(result.content[0]?.text).toContain("needle in transcript");
	});

	it("executes search_session_history with default filesystem reader on an explicit temp file path", async () => {
		const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "pi-ts-test-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(file, jsonlLine("user", "unique keyword filesystem"), "utf-8");
			const mock = makePiMock();
			createTranscriptSearchExtension()(mock.pi as never);
			const tool = mock.tools[0] as { execute: (...args: unknown[]) => Promise<{ details: { count: number } }> };
			const result = await tool.execute("tc2", { path: file, query: "filesystem" }, undefined, undefined, {});
			expect(result.details.count).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
