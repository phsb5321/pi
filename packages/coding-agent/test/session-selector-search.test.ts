import { describe, expect, it } from "vitest";
import type { SessionInfo } from "../src/core/session-manager.ts";
import { filterAndSortSessions } from "../src/modes/interactive/components/session-selector-search.ts";

function makeSession(
	overrides: Partial<SessionInfo> & { id: string; modified: Date; allMessagesText: string },
): SessionInfo {
	return {
		path: `/tmp/${overrides.id}.jsonl`,
		id: overrides.id,
		cwd: overrides.cwd ?? "",
		name: overrides.name,
		created: overrides.created ?? new Date(0),
		modified: overrides.modified,
		messageCount: overrides.messageCount ?? 1,
		firstMessage: overrides.firstMessage ?? "(no messages)",
		allMessagesText: overrides.allMessagesText,
	};
}

describe("session selector search", () => {
	it("filters by quoted phrase with whitespace normalization", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "a",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "node\n\n   cve was discussed",
			}),
			makeSession({
				id: "b",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				allMessagesText: "node something else",
			}),
		];

		const result = filterAndSortSessions(sessions, '"node cve"', "recent");
		expect(result.map((s) => s.id)).toEqual(["a"]);
	});

	it("filters by regex (re:) and is case-insensitive", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "a",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				allMessagesText: "Brave is great",
			}),
			makeSession({
				id: "b",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "bravery is not the same",
			}),
		];

		const result = filterAndSortSessions(sessions, "re:\\bbrave\\b", "recent");
		expect(result.map((s) => s.id)).toEqual(["a"]);
	});

	it("recent sort preserves input order", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "newer",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
			makeSession({
				id: "older",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
			makeSession({
				id: "nomatch",
				modified: new Date("2026-01-04T00:00:00.000Z"),
				allMessagesText: "something else",
			}),
		];

		const result = filterAndSortSessions(sessions, '"brave"', "recent");
		expect(result.map((s) => s.id)).toEqual(["newer", "older"]);
	});

	it("relevance sort orders by score and tie-breaks by modified desc", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "message",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
			makeSession({
				id: "name",
				name: "Brave work",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "xxxx",
			}),
		];

		const result1 = filterAndSortSessions(sessions, '"brave"', "relevance");
		expect(result1.map((s) => s.id)).toEqual(["name", "message"]);

		const tieSessions: SessionInfo[] = [
			makeSession({
				id: "newer",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
			makeSession({
				id: "older",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
		];

		const result2 = filterAndSortSessions(tieSessions, '"brave"', "relevance");
		expect(result2.map((s) => s.id)).toEqual(["newer", "older"]);
	});

	// #11220
	it("ignores the position of a match in message text", () => {
		const filler = "lorem ipsum dolor sit amet ".repeat(400);
		const sessions: SessionInfo[] = [
			makeSession({
				id: "early",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: `opus ${filler}`,
			}),
			makeSession({
				id: "deep",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				allMessagesText: `${filler} we discussed the opus model`,
			}),
			makeSession({
				id: "scattered",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: filler,
			}),
		];

		const result = filterAndSortSessions(sessions, "opus", "relevance");
		expect(result.map((s) => s.id)).toEqual(["deep", "early"]);
	});

	// #11024
	it("does not match scattered characters in session ids", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "019e9024-aaaa-7bbb-8ccc-dddddddddddd",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "unrelated",
			}),
			makeSession({
				id: "01a1ffff-aaaa-7bbb-8ccc-dddddddddddd",
				name: "#1024 TDD bare env",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "unrelated",
			}),
		];

		expect(filterAndSortSessions(sessions, "1024", "relevance").map((s) => s.name)).toEqual(["#1024 TDD bare env"]);
		expect(filterAndSortSessions(sessions, "9024-aa", "relevance").map((s) => s.id)).toEqual([
			"019e9024-aaaa-7bbb-8ccc-dddddddddddd",
		]);
	});

	it("ranks name text, then message text, then scattered name matches", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "scattered-name",
				name: "c-a-c-h-e notes",
				modified: new Date("2026-01-04T00:00:00.000Z"),
				allMessagesText: "unrelated",
			}),
			makeSession({
				id: "message",
				name: "Other work",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "A discussion mentioning the cache.",
			}),
			makeSession({
				id: "name",
				name: "Cache work",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "Summary",
			}),
		];

		expect(filterAndSortSessions(sessions, "cache", "relevance").map((s) => s.id)).toEqual([
			"name",
			"message",
			"scattered-name",
		]);
	});

	it("matches each token within a single field", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "split",
				name: "Fuzzy",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "search ranking",
			}),
		];

		expect(filterAndSortSessions(sessions, "fuzzy ranking", "relevance").map((s) => s.id)).toEqual(["split"]);
		expect(filterAndSortSessions(sessions, "zzysea", "relevance")).toEqual([]);
		expect(filterAndSortSessions(sessions, "re:fuzzy search", "relevance")).toEqual([]);
	});

	it("ranks regex name matches first", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "message",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
			makeSession({
				id: "name",
				name: "Brave",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "xxxx",
			}),
		];

		expect(filterAndSortSessions(sessions, "re:\\bbrave\\b", "relevance").map((s) => s.id)).toEqual([
			"name",
			"message",
		]);
	});

	it("returns empty list for invalid regex", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "a",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "brave",
			}),
		];

		const result = filterAndSortSessions(sessions, "re:(", "recent");
		expect(result).toEqual([]);
	});

	describe("name filter", () => {
		const sessions: SessionInfo[] = [
			makeSession({
				id: "named1",
				name: "My Project",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				allMessagesText: "blueberry",
			}),
			makeSession({
				id: "named2",
				name: "Another Named",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				allMessagesText: "blueberry",
			}),
			makeSession({
				id: "other1",
				modified: new Date("2026-01-04T00:00:00.000Z"),
				allMessagesText: "blueberry",
			}),
			makeSession({
				id: "other2",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				allMessagesText: "blueberry",
			}),
		];

		it("returns all sessions when nameFilter is 'all'", () => {
			const result = filterAndSortSessions(sessions, "", "recent", "all");
			expect(result.map((session) => session.id)).toEqual(["named1", "named2", "other1", "other2"]);
		});

		it("returns only named sessions when nameFilter is 'named'", () => {
			const result = filterAndSortSessions(sessions, "", "recent", "named");
			expect(result.map((session) => session.id)).toEqual(["named1", "named2"]);
		});

		it("applies name filter before search query", () => {
			const result = filterAndSortSessions(sessions, "blueberry", "recent", "named");
			expect(result.map((session) => session.id)).toEqual(["named1", "named2"]);
		});

		it("excludes whitespace-only names from named filter", () => {
			const sessionsWithWhitespace: SessionInfo[] = [
				makeSession({
					id: "whitespace",
					name: "   ",
					modified: new Date("2026-01-01T00:00:00.000Z"),
					allMessagesText: "test",
				}),
				makeSession({
					id: "empty",
					name: "",
					modified: new Date("2026-01-02T00:00:00.000Z"),
					allMessagesText: "test",
				}),
				makeSession({
					id: "named",
					name: "Real Name",
					modified: new Date("2026-01-03T00:00:00.000Z"),
					allMessagesText: "test",
				}),
			];

			const result = filterAndSortSessions(sessionsWithWhitespace, "", "recent", "named");
			expect(result.map((session) => session.id)).toEqual(["named"]);
		});
	});
});

describe("bounded message search copies", () => {
	function countLowering(texts: string[], run: (counts: Map<string, number>) => void): void {
		const original = String.prototype.toLowerCase;
		const counts = new Map(texts.map((text) => [text, 0]));
		String.prototype.toLowerCase = function (): string {
			const text = String(this);
			if (counts.has(text)) counts.set(text, counts.get(text)! + 1);
			return original.call(this);
		};
		try {
			run(counts);
		} finally {
			String.prototype.toLowerCase = original;
		}
	}

	it("does not retain oversized copies across queries but reuses them within a multi-token query", () => {
		const text = "CACHE ALPHÉ BETA\n".repeat(65536) + "é";
		const session = makeSession({ id: "big", modified: new Date(0), allMessagesText: text });
		countLowering([text], (counts) => {
			expect(filterAndSortSessions([session], 'alphé "beta cache"', "recent")).toEqual([session]);
			expect(counts.get(text)).toBe(1);
			expect(filterAndSortSessions([session], 'alphé "beta cache"', "recent")).toEqual([session]);
			expect(counts.get(text)).toBe(2);
		});
	});

	it("evicts older copies across live sessions while retaining the recent entry", () => {
		const texts = Array.from({ length: 12 }, (_, i) => ("CACHE ALPHÉ BETA " + i + "\n").repeat(10000) + "é");
		const sessions = texts.map((text, i) =>
			makeSession({ id: "bounded-" + i, modified: new Date(0), allMessagesText: text }),
		);
		countLowering(texts, (counts) => {
			for (const session of sessions) {
				expect(filterAndSortSessions([session], '"alphé beta"', "recent")).toEqual([session]);
			}
			expect(filterAndSortSessions([sessions[11]!], "alphé", "recent")).toEqual([sessions[11]]);
			expect(counts.get(texts[11]!)).toBe(1);
			expect(filterAndSortSessions([sessions[0]!], "alphé", "recent")).toEqual([sessions[0]]);
			expect(counts.get(texts[0]!)).toBe(2);
		});
	});

	it("preserves exact Unicode case, whitespace, source replacement and regex behavior", () => {
		const text = "ΟΣ İ  CACHE\nBETA ".repeat(65000);
		const session = makeSession({ id: "unicode", modified: new Date(0), allMessagesText: text });
		expect(filterAndSortSessions([session], '"ος i̇ cache beta"', "relevance")).toEqual([session]);
		expect(filterAndSortSessions([session], "re:CACHE\\s+BETA", "recent")).toEqual([session]);
		session.allMessagesText = "OTHER TOKEN";
		expect(filterAndSortSessions([session], '"cache beta"', "recent")).toEqual([]);
		expect(filterAndSortSessions([session], "other", "recent")).toEqual([session]);
	});
});

describe("allocation-free ASCII and normalized phrase matching", () => {
	it("uses no lowercase history copy for large ASCII literals and phrases", () => {
		const text = "CACHE  ALPHA\nBETA [LITERAL]+ ".repeat(40000);
		const session = makeSession({ id: "ascii", modified: new Date(0), allMessagesText: text });
		const original = String.prototype.toLowerCase;
		let calls = 0;
		String.prototype.toLowerCase = function (): string {
			if (String(this) === text) calls++;
			return original.call(this);
		};
		try {
			for (let i = 0; i < 2; i++) {
				expect(filterAndSortSessions([session], 'alpha "beta [literal]+"', "recent")).toEqual([session]);
				expect(filterAndSortSessions([session], '"beta literal"', "recent")).toEqual([]);
			}
			expect(calls).toBe(0);
		} finally {
			String.prototype.toLowerCase = original;
		}
	});

	it("agrees with full Unicode normalization for literal punctuation, whitespace and long phrases", () => {
		const texts = [
			"  CACHE\tALPHA\nBETA [LITERAL]+  ",
			"  OS\tΟΣ İ\u00a0[ALPHA]+ \u2028BETA  ",
			"CACHE ALPHA\nBETA " + "A ".repeat(400),
			"CACHE  ALPHA\nBETA [LITERAL]+ ".repeat(4000),
			"ΟΣ İ  CACHE\nBETA ".repeat(5000),
		];
		const phrases = [
			"cache alpha",
			"alpha beta",
			"[literal]+",
			"beta [literal]+",
			"ος i̇",
			"i̇ [alpha]+ beta",
			"not found",
			"a ".repeat(300).trim(),
			"a beta",
		];
		for (const text of texts) {
			const session = makeSession({ id: "case", modified: new Date(0), allMessagesText: text });
			for (const phrase of phrases) {
				const expected = text
					.toLowerCase()
					.replace(/\s+/g, " ")
					.trim()
					.includes(phrase.toLowerCase().replace(/\s+/g, " ").trim());
				expect(filterAndSortSessions([session], '"' + phrase + '"', "recent").length).toBe(expected ? 1 : 0);
			}
		}
	});
});

describe("mixed Unicode ASCII search", () => {
	it("does not lowercase large mixed histories for bounded ASCII tokens and phrases", () => {
		const text = "Ω CACHE ALPHA\nBETA K İ ſ ".repeat(7000);
		const session = makeSession({ id: "000", cwd: "/000", modified: new Date(0), allMessagesText: text });
		const original = String.prototype.toLowerCase;
		let copies = 0;
		String.prototype.toLowerCase = function (): string {
			if (String(this) === text) copies++;
			return original.call(this);
		};
		try {
			for (let i = 0; i < 2; i++) {
				expect(filterAndSortSessions([session], 'alpha "beta k" i', "recent")).toEqual([session]);
				expect(filterAndSortSessions([session], '"i s"', "recent")).toEqual([]);
			}
			if (process.versions.unicode === "17.0") expect(copies).toBe(0);
		} finally {
			String.prototype.toLowerCase = original;
		}
	});
	it("matches the full lowercase oracle for special folds, expansion, whitespace and punctuation", () => {
		const parts = ["AİB", "Aİ", "AKB", "ſ", "İ", "Iİ", "İI", "İ k", "K\tİ", "A I", "Σς", "[+]", "A\nB", "é"];
		const queries = [
			"i",
			"k",
			"s",
			"a",
			"ia",
			"ai",
			"ik",
			"ki",
			"ii",
			"kk",
			"is",
			"si",
			"i k",
			"k i",
			"a i",
			"i a",
			"s i",
			"[+]",
			"a b",
			"a.b",
		];
		for (const part of parts) {
			const text = ("Ω " + part + " Ω ").repeat(16000);
			const session = makeSession({ id: "000", cwd: "/000", modified: new Date(0), allMessagesText: text });
			const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
			for (const q of queries) {
				expect(filterAndSortSessions([session], `"${q}"`, "recent").length, JSON.stringify({ part, q })).toBe(
					normalized.includes(q) ? 1 : 0,
				);
			}
		}
	});
});
