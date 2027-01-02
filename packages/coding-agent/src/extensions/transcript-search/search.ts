/**
 * Pure parsing, secret redaction, and BM25-style ranking helpers for session `.jsonl` transcripts.
 */

export interface TranscriptEntry {
	/** 1-based physical line number in the source `.jsonl` file. */
	line: number;
	/** Alias of `line` for callers that prefer explicit naming. */
	lineNumber: number;
	role: string;
	timestamp?: string;
	text: string;
}

export interface SearchOptions {
	maxResults?: number;
	caseSensitive?: boolean;
	role?: string;
}

export interface SearchMatch {
	line: number;
	lineNumber: number;
	role: string;
	timestamp?: string;
	snippet: string;
	score: number;
}

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
	{ pattern: /Bearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: "Bearer [REDACTED]" },
	{ pattern: /AKIA[0-9A-Z]{16}/g, replacement: "[REDACTED]" },
	{ pattern: /sk-[A-Za-z0-9]{20,}/g, replacement: "[REDACTED]" },
	{ pattern: /ghp_[A-Za-z0-9]{20,}/g, replacement: "[REDACTED]" },
];

export function redactSecrets(text: string): string {
	let out = text;
	for (const { pattern, replacement } of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

function extractContentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") parts.push(part);
		else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
			parts.push((part as { text: string }).text);
		}
	}
	return parts.join("\n");
}

function parseLine(raw: string, lineNumber: number): TranscriptEntry | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	let obj: unknown;
	try {
		obj = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!obj || typeof obj !== "object" || (obj as { type?: unknown }).type !== "message") return undefined;
	const record = obj as { message?: unknown; timestamp?: unknown };
	if (!record.message || typeof record.message !== "object") return undefined;
	const msg = record.message as { role?: unknown; content?: unknown };
	const text = extractContentText(msg.content);
	if (!text) return undefined;
	return {
		line: lineNumber,
		lineNumber,
		role: typeof msg.role === "string" ? msg.role : "unknown",
		timestamp: typeof record.timestamp === "string" ? record.timestamp : undefined,
		text,
	};
}

export function parseSessionJsonl(text: string): TranscriptEntry[] {
	const entries: TranscriptEntry[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const entry = parseLine(lines[i] ?? "", i + 1);
		if (entry) entries.push(entry);
	}
	return entries;
}

function tokenize(text: string): string[] {
	return text.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
}

function makeSnippet(text: string, index: number, matchLength: number): string {
	const start = Math.max(0, index - 80);
	const end = Math.min(text.length, index + Math.max(matchLength, 1) + 80);
	const body = text.slice(start, end).replace(/\s+/g, " ").trim();
	const prefix = start > 0 ? "…" : "";
	const suffix = end < text.length ? "…" : "";
	return redactSecrets(`${prefix}${body}${suffix}`);
}

function findFirstMatch(haystack: string, terms: string[]): { index: number; length: number } {
	let best = -1;
	let length = 0;
	for (const term of terms) {
		const idx = haystack.indexOf(term);
		if (idx !== -1 && (best === -1 || idx < best)) {
			best = idx;
			length = term.length;
		}
	}
	return { index: best, length };
}

function bm25Score(tf: number, idf: number, docLength: number, avgLength: number): number {
	const k1 = 1.5;
	const b = 0.75;
	const norm = tf * (k1 + 1);
	const denom = tf + k1 * (1 - b + b * (docLength / (avgLength || 1)));
	return idf * (norm / denom);
}

export function searchEntries(entries: TranscriptEntry[], query: string, opts: SearchOptions = {}): SearchMatch[] {
	const caseSensitive = opts.caseSensitive ?? false;
	const rawTerms = tokenize(query.trim());
	const terms = caseSensitive ? rawTerms : rawTerms.map((t) => t.toLowerCase());
	if (terms.length === 0) return [];

	const pool = opts.role ? entries.filter((e) => e.role === opts.role) : entries;
	const normDocs = pool.map((e) => (caseSensitive ? e.text : e.text.toLowerCase()));
	const docLengths = normDocs.map((d) => Math.max(1, tokenize(d).length));
	const avgLength = docLengths.reduce((a, b) => a + b, 0) / (pool.length || 1);
	const maxResults = opts.maxResults && opts.maxResults > 0 ? Math.floor(opts.maxResults) : 10;

	const matches: SearchMatch[] = [];
	for (let i = 0; i < pool.length; i++) {
		const haystack = normDocs[i] ?? "";
		const words = tokenize(haystack);
		let score = 0;
		for (const term of terms) {
			const tf = words.reduce((count, w) => count + (w === term ? 1 : 0), 0);
			if (tf === 0) continue;
			const df = normDocs.filter((d) => tokenize(d).includes(term)).length;
			const idf = Math.log(1 + (pool.length - df + 0.5) / (df + 0.5));
			score += bm25Score(tf, idf, docLengths[i] ?? 1, avgLength);
		}
		if (score <= 0) continue;
		const { index, length } = findFirstMatch(haystack, terms);
		const pos = index === -1 ? 0 : index;
		const entry = pool[i];
		if (!entry) continue;
		matches.push({
			line: entry.line,
			lineNumber: entry.line,
			role: entry.role,
			timestamp: entry.timestamp,
			snippet: makeSnippet(entry.text, pos, length),
			score,
		});
	}

	return matches.sort((a, b) => b.score - a.score || a.line - b.line).slice(0, maxResults);
}
