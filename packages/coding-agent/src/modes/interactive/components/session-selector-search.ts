import { fuzzyMatch } from "@earendil-works/pi-tui";
import type { SessionInfo } from "../../../core/session-manager.ts";

export type SortMode = "threaded" | "recent" | "relevance";

export type NameFilter = "all" | "named";

export interface ParsedSearchQuery {
	mode: "tokens" | "regex";
	tokens: { kind: "fuzzy" | "phrase"; value: string }[];
	regex: RegExp | null;
	/** If set, parsing failed and we should treat query as non-matching. */
	error?: string;
}

export interface MatchResult {
	matches: boolean;
	/** Lower is better; only meaningful when matches === true */
	score: number;
}

function normalizeWhitespaceLower(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Match tiers, best first. Each token is scored by the best field it matches; tiers dominate
 * fuzzy scores so an exact hit anywhere beats a scattered subsequence in a short field.
 */
const TIER_NAME = 0; // query text appears in the session name
const TIER_TEXT = 1; // query text appears in the session id, messages, or cwd
const TIER_FUZZY = 2; // query characters appear scattered in the session name or cwd
const TIER_WEIGHT = 1_000_000;

interface LowercaseCache {
	source: string;
	lower: string;
}

/**
 * Bound the optional normalized search copies across live sessions. Weak session
 * keys do not pin SessionInfo; the LRU holds only text and a conservative payload
 * estimate (including the source and lowercase text).
 */
const MESSAGE_CACHE_BYTES = 4 * 1024 * 1024;
interface MessageTextSlot {
	cached?: LowercaseCache;
}
const messageTextCache = new WeakMap<SessionInfo, MessageTextSlot>();
const retainedMessageText = new Map<MessageTextSlot, number>();
let retainedMessageBytes = 0;

function evictMessageText(slot: MessageTextSlot): void {
	const bytes = retainedMessageText.get(slot);
	if (bytes !== undefined) {
		retainedMessageText.delete(slot);
		retainedMessageBytes -= bytes;
	}
	// Clear the strong text reference even while the session remains live.
	// WeakRef.deref would keep an evicted entry alive until the JS job ends.
	slot.cached = undefined;
}

/** Release optional lowercase copies when the owning selector leaves or reloads its sessions. */
export function releaseSessionSearchCache(sessions: readonly SessionInfo[]): void {
	for (const session of sessions) {
		const slot = messageTextCache.get(session);
		if (slot) {
			evictMessageText(slot);
			messageTextCache.delete(session);
		}
	}
}

function getMessageText(session: SessionInfo): LowercaseCache {
	const source = session.allMessagesText;
	let slot = messageTextCache.get(session);
	if (!slot) {
		slot = {};
		messageTextCache.set(session, slot);
	}
	if (slot.cached?.source === source) {
		const bytes = retainedMessageText.get(slot)!;
		retainedMessageText.delete(slot);
		retainedMessageText.set(slot, bytes);
		return slot.cached;
	}
	evictMessageText(slot);
	const cached = { source, lower: source.toLowerCase() };
	// Count UTF-16 code units pessimistically and reserve per-entry overhead.
	const bytes = 128 + 2 * (source.length + cached.lower.length);
	if (bytes <= MESSAGE_CACHE_BYTES) {
		while (retainedMessageBytes + bytes > MESSAGE_CACHE_BYTES) {
			evictMessageText(retainedMessageText.keys().next().value!);
		}
		slot.cached = cached;
		retainedMessageText.set(slot, bytes);
		retainedMessageBytes += bytes;
	}
	return cached;
}

// A normalized nonempty phrase starts and ends with non-whitespace.
// Matching its literal words separated by whitespace is equivalent to matching
// against the fully normalized text, without allocating another history copy.
function escapeRegex(value: string): string {
	return value.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
}

function phrasePattern(phrase: string): string {
	return phrase.split(" ").map(escapeRegex).join("\\s+");
}

const MAX_LITERAL_PATTERN_LENGTH = 512;
const LARGE_ASCII_SEARCH_LENGTH = 64 * 1024;

function containsPhrase(lower: string, phrase: string): boolean {
	if (!phrase.includes(" ")) return lower.includes(phrase);
	if (phrase.length > MAX_LITERAL_PATTERN_LENGTH) {
		return lower.replace(/\s+/g, " ").trim().includes(phrase);
	}
	return new RegExp(phrasePattern(phrase)).test(lower);
}

// Exact ASCII queries against mixed Unicode without materializing lowercase history.
// Non-ASCII queries, unnormalized phrases, and long queries remain on the existing path.
function compileAsciiQuery(value: string, phrase: boolean): RegExp {
	if (!value || value.length > 512 || /[^\x00-\x7f]/.test(value) || value !== value.toLowerCase()) {
		throw new RangeError("expected bounded lowercase ASCII query");
	}
	let pattern = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		if (phrase && ch === " ") pattern += "\\s+";
		else if (ch === "k") pattern += "[k\u212a]";
		// U+0130 lowercases to i + combining dot. Only a terminal i may
		// match it: any subsequent ASCII character would hit the dot.
		else if (ch === "i" && i === value.length - 1) pattern += "[i\u0130]";
		else pattern += ch.replace(/[.*+?^{}$()|[\]\\]/g, "\\$&");
	}
	// Non-u ignoreCase excludes non-ASCII to ASCII folds such as long s.
	return new RegExp(pattern, "i");
}

// The pinned Node Unicode table has been exhaustively checked for ASCII folds.
// Unknown Unicode versions keep the original exact fallback.
const supportsMixedAsciiSearch = process.versions.unicode === "17.0";

type MessageMatches = (value: string, phrase: boolean) => boolean;

function createMessageMatcher(session: SessionInfo): MessageMatches {
	let messageCache: LowercaseCache | undefined;
	let ascii: boolean | undefined;
	return (value, phrase) => {
		const source = session.allMessagesText;
		// UTF-8 byte length equals UTF-16 length only for ASCII strings.
		// With ASCII text and query, case-insensitive literal matching is
		// exactly equivalent to lowercasing both, including whitespace.
		if (source.length >= LARGE_ASCII_SEARCH_LENGTH && value.length <= MAX_LITERAL_PATTERN_LENGTH) {
			if (supportsMixedAsciiSearch && !/[^\x00-\x7f]/.test(value)) {
				return compileAsciiQuery(value, phrase).test(source);
			}
			ascii ??= Buffer.byteLength(source, "utf8") === source.length;
			if (ascii) {
				if (/[^\x00-\x7f]/.test(value)) return false;
				return new RegExp(phrase ? phrasePattern(value) : escapeRegex(value), "i").test(source);
			}
		}
		messageCache ??= getMessageText(session);
		return phrase ? containsPhrase(messageCache.lower, value) : messageCache.lower.includes(value);
	};
}

function tierScore(tier: number, score = 0): number {
	return tier * TIER_WEIGHT + score;
}

/** Exact (case-insensitive) text match. Messages and ids are only matched exactly: scattered matches in them are noise. */
function matchLiteralToken(session: SessionInfo, value: string, messageMatches: MessageMatches): number | undefined {
	const name = session.name?.toLowerCase() ?? "";
	if (name.includes(value)) return tierScore(TIER_NAME, fuzzyMatch(value, name).score);
	if (session.id.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
	if (messageMatches(value, false)) return tierScore(TIER_TEXT);
	if (session.cwd.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
	return undefined;
}

function matchFuzzyToken(session: SessionInfo, value: string, messageMatches: MessageMatches): number | undefined {
	const literal = matchLiteralToken(session, value.toLowerCase(), messageMatches);
	if (literal !== undefined) return literal;

	let best: number | undefined;
	for (const field of [session.name ?? "", session.cwd]) {
		const m = fuzzyMatch(value, field);
		if (m.matches && (best === undefined || m.score < best)) best = m.score;
	}
	return best === undefined ? undefined : tierScore(TIER_FUZZY, best);
}

function matchPhraseToken(session: SessionInfo, phrase: string, messageMatches: MessageMatches): number | undefined {
	const name = normalizeWhitespaceLower(session.name ?? "");
	if (name.includes(phrase)) return tierScore(TIER_NAME, fuzzyMatch(phrase, name).score);
	if (session.id.toLowerCase().includes(phrase)) return tierScore(TIER_TEXT);
	if (messageMatches(phrase, true)) return tierScore(TIER_TEXT);
	if (normalizeWhitespaceLower(session.cwd).includes(phrase)) return tierScore(TIER_TEXT);
	return undefined;
}

function matchRegex(session: SessionInfo, regex: RegExp): number | undefined {
	if (session.name && regex.test(session.name)) return tierScore(TIER_NAME);
	if (regex.test(session.id) || regex.test(session.allMessagesText) || regex.test(session.cwd)) {
		return tierScore(TIER_TEXT);
	}
	return undefined;
}

export function hasSessionName(session: SessionInfo): boolean {
	return Boolean(session.name?.trim());
}

function matchesNameFilter(session: SessionInfo, filter: NameFilter): boolean {
	if (filter === "all") return true;
	return hasSessionName(session);
}

export function parseSearchQuery(query: string): ParsedSearchQuery {
	const trimmed = query.trim();
	if (!trimmed) {
		return { mode: "tokens", tokens: [], regex: null };
	}

	// Regex mode: re:<pattern>
	if (trimmed.startsWith("re:")) {
		const pattern = trimmed.slice(3).trim();
		if (!pattern) {
			return { mode: "regex", tokens: [], regex: null, error: "Empty regex" };
		}
		try {
			return { mode: "regex", tokens: [], regex: new RegExp(pattern, "i") };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { mode: "regex", tokens: [], regex: null, error: msg };
		}
	}

	// Token mode with quote support.
	// Example: foo "node cve" bar
	const tokens: { kind: "fuzzy" | "phrase"; value: string }[] = [];
	let buf = "";
	let inQuote = false;
	let hadUnclosedQuote = false;

	const flush = (kind: "fuzzy" | "phrase"): void => {
		const v = buf.trim();
		buf = "";
		if (!v) return;
		tokens.push({ kind, value: v });
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		if (ch === '"') {
			if (inQuote) {
				flush("phrase");
				inQuote = false;
			} else {
				flush("fuzzy");
				inQuote = true;
			}
			continue;
		}

		if (!inQuote && /\s/.test(ch)) {
			flush("fuzzy");
			continue;
		}

		buf += ch;
	}

	if (inQuote) {
		hadUnclosedQuote = true;
	}

	// If quotes were unbalanced, fall back to plain whitespace tokenization.
	if (hadUnclosedQuote) {
		return {
			mode: "tokens",
			tokens: trimmed
				.split(/\s+/)
				.map((t) => t.trim())
				.filter((t) => t.length > 0)
				.map((t) => ({ kind: "fuzzy" as const, value: t })),
			regex: null,
		};
	}

	flush(inQuote ? "phrase" : "fuzzy");

	return { mode: "tokens", tokens, regex: null };
}

/**
 * Each field is matched separately, so a token never matches across field boundaries.
 * Different tokens may match different fields.
 */
export function matchSession(session: SessionInfo, parsed: ParsedSearchQuery): MatchResult {
	if (parsed.mode === "regex") {
		if (!parsed.regex) {
			return { matches: false, score: 0 };
		}
		const score = matchRegex(session, parsed.regex);
		return score === undefined ? { matches: false, score: 0 } : { matches: true, score };
	}

	const messageMatches = createMessageMatcher(session);
	let totalScore = 0;

	for (const token of parsed.tokens) {
		let score: number | undefined;
		if (token.kind === "phrase") {
			const phrase = normalizeWhitespaceLower(token.value);
			if (!phrase) continue;
			score = matchPhraseToken(session, phrase, messageMatches);
		} else {
			score = matchFuzzyToken(session, token.value, messageMatches);
		}
		if (score === undefined) return { matches: false, score: 0 };
		totalScore += score;
	}

	return { matches: true, score: totalScore };
}

export function filterAndSortSessions(
	sessions: SessionInfo[],
	query: string,
	sortMode: SortMode,
	nameFilter: NameFilter = "all",
): SessionInfo[] {
	const nameFiltered =
		nameFilter === "all" ? sessions : sessions.filter((session) => matchesNameFilter(session, nameFilter));
	const trimmed = query.trim();
	if (!trimmed) return nameFiltered;

	const parsed = parseSearchQuery(query);
	if (parsed.error) return [];

	// Recent mode: filter only, keep incoming order.
	if (sortMode === "recent") {
		const filtered: SessionInfo[] = [];
		for (const s of nameFiltered) {
			const res = matchSession(s, parsed);
			if (res.matches) filtered.push(s);
		}
		return filtered;
	}

	// Relevance mode: sort by score, tie-break by modified desc.
	const scored: { session: SessionInfo; score: number }[] = [];
	for (const s of nameFiltered) {
		const res = matchSession(s, parsed);
		if (!res.matches) continue;
		scored.push({ session: s, score: res.score });
	}

	scored.sort((a, b) => {
		if (a.score !== b.score) return a.score - b.score;
		return b.session.modified.getTime() - a.session.modified.getTime();
	});

	return scored.map((r) => r.session);
}
