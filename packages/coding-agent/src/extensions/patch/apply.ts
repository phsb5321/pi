/**
 * Applies parsed update chunks to a file's text. Context is located by four comparisons in order —
 * exact, trailing whitespace ignored, fully trimmed, then typographic punctuation normalized — so a
 * model that reflowed a quote or an indent still lands on the right lines.
 */

import { splitBom } from "../../utils/text.ts";
import type { UpdateFileChunk } from "./parser.ts";

export interface FileUpdate {
	/** The new text of the file, without a byte order mark. */
	readonly content: string;
	/** Whether the file should keep or gain a byte order mark. */
	readonly bom: boolean;
}

/** A splice of the file's lines: remove `remove` lines at `start` and put `insert` there. */
type LineReplacement = readonly [start: number, remove: number, insert: readonly string[]];

/** `original` with `chunks` applied. Throws naming the lines it could not find. */
export function applyUpdateChunks(path: string, chunks: readonly UpdateFileChunk[], original: string): FileUpdate {
	const source = splitBom(original);
	const lines = source.text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const replacements = computeReplacements(lines, path, chunks);
	for (const [start, remove, insert] of replacements.reverse()) lines.splice(start, remove, ...insert);
	// The split dropped the file's terminating newline, so restore exactly one and keep any trailing blank line.
	lines.push("");
	const next = splitBom(lines.join("\n"));
	return { content: next.text, bom: source.bom !== "" || next.bom !== "" };
}

/**
 * Where each chunk of `chunks` lands in `lines`, sorted by position. Chunks are located in order, each
 * searched from the end of the one before, so repeated blocks match the occurrence the patch meant.
 */
function computeReplacements(
	lines: readonly string[],
	path: string,
	chunks: readonly UpdateFileChunk[],
): LineReplacement[] {
	const replacements: LineReplacement[] = [];
	let lineIndex = 0;
	for (const chunk of chunks) {
		if (chunk.changeContext) {
			const context = seek(lines, [chunk.changeContext], lineIndex);
			if (context === -1) throw new Error(`Failed to find context '${chunk.changeContext}' in ${path}`);
			lineIndex = context + 1;
		}
		if (chunk.oldLines.length === 0) {
			// Nothing to match: a pure insertion goes to the end of the file.
			replacements.push([lines.length, 0, chunk.newLines]);
			continue;
		}
		const found = locateChunk(lines, chunk, lineIndex, path);
		replacements.push(found);
		lineIndex = found[0] + found[1];
	}
	return replacements.sort((left, right) => left[0] - right[0]);
}

function locateChunk(
	lines: readonly string[],
	chunk: UpdateFileChunk,
	lineIndex: number,
	path: string,
): LineReplacement {
	const locate = (pattern: readonly string[]): number =>
		chunk.endOfFile ? seekAtEnd(lines, pattern, lineIndex) : seek(lines, pattern, lineIndex);

	let oldLines = chunk.oldLines;
	let newLines = chunk.newLines;
	let found = locate(oldLines);
	// A trailing blank context line the patch invented is not in the file; drop it from both sides and retry.
	if (found === -1 && oldLines.at(-1) === "") {
		oldLines = oldLines.slice(0, -1);
		if (newLines.at(-1) === "") newLines = newLines.slice(0, -1);
		found = locate(oldLines);
	}
	if (found === -1 && chunk.oldLines.every((line) => line === "")) {
		const expected =
			chunk.oldLines.length === 1 ? "an expected blank line" : `${chunk.oldLines.length} consecutive blank lines`;
		throw new Error(`Failed to find ${expected} in ${path}`);
	}
	if (found === -1) throw new Error(`Failed to find expected lines in ${path}:\n${chunk.oldLines.join("\n")}`);
	return [found, oldLines.length, newLines];
}

type LineComparison = (left: string, right: string) => boolean;

const exact: LineComparison = (left, right) => left === right;
const rstrip: LineComparison = (left, right) => left.trimEnd() === right.trimEnd();
const trim: LineComparison = (left, right) => left.trim() === right.trim();
const normalized: LineComparison = (left, right) => normalize(left.trim()) === normalize(right.trim());

/** Looser before stricter would match the wrong lines, so every comparison scans the whole file first. */
const COMPARISONS: readonly LineComparison[] = [exact, rstrip, trim, normalized];

/** The first offset at or after `start` where `pattern` matches `lines`; -1 if it matches nowhere. */
function seek(lines: readonly string[], pattern: readonly string[], start: number): number {
	if (pattern.length === 0) return -1;
	for (const compare of COMPARISONS) {
		for (let offset = start; offset <= lines.length - pattern.length; offset++) {
			if (matches(lines, pattern, offset, compare)) return offset;
		}
	}
	return -1;
}

/** Where `pattern` matches the last lines of `lines`, for a chunk marked `*** End of File`; -1 if it does not. */
function seekAtEnd(lines: readonly string[], pattern: readonly string[], start: number): number {
	if (pattern.length === 0) return -1;
	const offset = lines.length - pattern.length;
	if (offset < start) return -1;
	return COMPARISONS.some((compare) => matches(lines, pattern, offset, compare)) ? offset : -1;
}

function matches(
	lines: readonly string[],
	pattern: readonly string[],
	offset: number,
	compare: LineComparison,
): boolean {
	return pattern.every((line, index) => compare(lines[offset + index], line));
}

/** Typographic punctuation and exotic spaces folded to their ASCII form, for the last comparison. */
function normalize(value: string): string {
	return value
		.normalize("NFC")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}
