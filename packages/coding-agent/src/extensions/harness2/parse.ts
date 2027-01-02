/**
 * The two pure parsers for model replies: the file-envelope tree a proposer returns, and the
 * single anonymous id a selector returns.
 *
 * Ported from Google Research's Harness² (`harness2/core/selection.py`, the choice and why
 * readers, and the proposer's harvested tree). Copyright 2026 Google LLC, licensed under the
 * Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Adapted for Pi:
 * Harness² harvests an edited directory from the session's disk, while Pi has no session
 * workspace to harvest, so the tree travels in the reply as `=== FILE: <path> ===` envelopes.
 */

/** A harness tree: relative path to file content. */
export type HarnessTree = Record<string, string>;

/** What a selector's reply resolved to. */
export interface ChoiceResponse {
	choice: string;
	reason: string;
}

const FILE_START = /^\s*===\s*FILE:\s*(.+?)\s*===\s*$/;
const FILE_END = /^\s*===\s*END FILE\s*===\s*$/;

/**
 * Read `=== FILE: <path> ===` / `=== END FILE ===` blocks into a tree. Tolerates CRLF and code
 * fences around the blocks; throws with a line number on a malformed or unterminated block.
 */
export function parseFileEnvelopes(text: string): HarnessTree {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const tree: HarnessTree = {};
	let path: string | null = null;
	let openedAt = 0;
	let body: string[] = [];
	for (const [index, line] of lines.entries()) {
		if (path === null) {
			const start = FILE_START.exec(line);
			if (start !== null) {
				path = openedPath(start[1], index + 1, tree);
				openedAt = index + 1;
				body = [];
			}
			continue;
		}
		if (FILE_END.test(line)) {
			tree[path] = body.join("\n");
			path = null;
			continue;
		}
		body.push(line);
	}
	if (path !== null) {
		throw new Error(`file block "${path}" opened at line ${openedAt} is never closed`);
	}
	if (Object.keys(tree).length === 0) {
		throw new Error('no "=== FILE: <path> ===" blocks in the reply');
	}
	return tree;
}

/** The path a `=== FILE: ... ===` line opens, rejected when it is empty or already written. */
function openedPath(raw: string, line: number, tree: HarnessTree): string {
	const path = raw.trim();
	if (path === "") {
		throw new Error(`line ${line}: "=== FILE: ===" names no path`);
	}
	if (Object.hasOwn(tree, path)) {
		throw new Error(`line ${line}: "${path}" already has a file block earlier in the reply`);
	}
	return path;
}

const CHOICE_FENCE = /```choice\s*\n?\s*([A-Za-z0-9_-]+)\s*\n?\s*```/;
const CHOICE_LINE = /^[ \t>*-]*CHOICE\s*[:=]\s*`?([A-Za-z0-9_-]+)`?/gim;
const CHOICE_MARKER = /^[ \t>*-]*CHOICE\s*[:=]/im;
const WHY_BLOCK = /<why>([\s\S]*?)<\/why>/i;
const JSON_OBJECT = /\{[^{}]*"choice"[^{}]*\}/gi;

const MAX_REASON_CHARS = 2000;

/**
 * Resolve a selector's reply to one of `allowedIds`. Accepts a `CHOICE: <id>` line, a fenced
 * choice block, or a JSON object with a `"choice"` key; throws when the reply names no id, or
 * names one that is not in `allowedIds`.
 */
export function parseChoiceResponse(text: string, allowedIds: readonly string[]): ChoiceResponse {
	const body = text.replace(/\r\n?/g, "\n");
	const json = jsonChoice(body);
	const named = namedIds(body, json?.choice);
	const ids = allowedIds.join(", ");
	if (named.length === 0) {
		throw new Error(`no choice marker in the reply; expected a line "CHOICE: <id>" from ${ids}`);
	}
	const allowed = new Set(allowedIds);
	const choice = named.find((id) => allowed.has(id));
	if (choice === undefined) {
		throw new Error(`chose "${named[0]}", which is not one of ${ids}`);
	}
	const reason = choiceReason(body, json?.reason);
	return { choice, reason: reason.slice(0, MAX_REASON_CHARS) };
}

/** Every id the reply names, most authoritative first: the fence, the last line, then JSON. */
function namedIds(body: string, fromJson: string | undefined): string[] {
	const named: string[] = [];
	const fence = CHOICE_FENCE.exec(body);
	if (fence !== null) {
		named.push(fence[1]);
	}
	// The format asks for the choice as the very last thing, so a later line beats an earlier one.
	const lines = [...body.matchAll(CHOICE_LINE)].map((match) => match[1]);
	named.push(...lines.reverse());
	if (fromJson !== undefined) {
		named.push(fromJson);
	}
	return named;
}

/** The `<why>` block, else the JSON reason, else the prose around the choice marker. */
function choiceReason(body: string, fromJson: string | undefined): string {
	const why = WHY_BLOCK.exec(body);
	if (why !== null && why[1].trim() !== "") {
		return why[1].trim();
	}
	if (fromJson !== undefined && fromJson !== "") {
		return fromJson;
	}
	const markerAt = body.search(CHOICE_MARKER);
	if (markerAt < 0) {
		return body.trim();
	}
	const before = body.slice(0, markerAt).trim();
	if (before !== "") {
		return before;
	}
	return body.slice(markerAt).split("\n").slice(1).join("\n").trim();
}

/** The first JSON object in the reply that carries a string `"choice"`. */
function jsonChoice(body: string): ChoiceResponse | undefined {
	for (const match of body.matchAll(JSON_OBJECT)) {
		const parsed = readChoiceObject(match[0]);
		if (parsed !== undefined) {
			return parsed;
		}
	}
	return undefined;
}

/** Wire input: a JSON fragment from a model reply, trusted for nothing until it is checked. */
function readChoiceObject(text: string): ChoiceResponse | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	if (typeof record.choice !== "string") {
		return undefined;
	}
	const reason = record.reason ?? record.why ?? record.rationale;
	return {
		choice: record.choice.trim(),
		reason: typeof reason === "string" ? reason.trim() : "",
	};
}
