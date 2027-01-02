/**
 * Parses the `*** Begin Patch` / `*** End Patch` multi-file patch envelope into hunks. Pure: it never
 * touches the file system, so a malformed patch is rejected before anything is read or written.
 */

export interface UpdateFileChunk {
	/** Context and removed lines, in file order, without their `' '` or `'-'` marker. */
	readonly oldLines: readonly string[];
	/** Context and added lines, in file order, without their `' '` or `'+'` marker. */
	readonly newLines: readonly string[];
	/** The text after `@@`, a line the chunk must follow. */
	readonly changeContext?: string;
	/** The chunk was marked `*** End of File`, so it matches only at the end of the file. */
	readonly endOfFile?: boolean;
}

export type PatchHunk =
	| { readonly type: "add"; readonly path: string; readonly contents: string }
	| { readonly type: "delete"; readonly path: string }
	| {
			readonly type: "update";
			readonly path: string;
			readonly movePath?: string;
			readonly chunks: readonly UpdateFileChunk[];
	  };

export type PatchParseResult =
	| { readonly ok: true; readonly hunks: readonly PatchHunk[] }
	| { readonly ok: false; readonly error: string };

const BEGIN_PATCH = "*** Begin Patch";
const END_PATCH = "*** End Patch";
const ADD_HEADER = "*** Add File: ";
const DELETE_HEADER = "*** Delete File: ";
const UPDATE_HEADER = "*** Update File: ";
const MOVE_HEADER = "*** Move to: ";
const END_OF_FILE = "*** End of File";
const ENVIRONMENT_HEADER = "*** Environment ID:";

/** Some models wrap the envelope in a shell heredoc (`cat <<'EOF' … EOF`); the body is the patch. */
const HEREDOC = /^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/;

/** The hunks of `patchText`, or the first reason it is not a valid patch. */
export function parsePatch(patchText: string): PatchParseResult {
	const trimmed = patchText.trim();
	const lines = (trimmed.match(HEREDOC)?.[3] ?? trimmed)
		.split("\n")
		.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
	if (lines[0]?.trim() !== BEGIN_PATCH) return { ok: false, error: boundaryError("first") };
	// The envelope must close after it opened, so line 0 is never also the last line.
	const end = lines.at(-1)?.trim() === END_PATCH ? lines.length - 1 : -1;
	if (end <= 0) return { ok: false, error: boundaryError("last") };

	const hunks: PatchHunk[] = [];
	let index = 1;
	while (index < end) {
		const header = lines[index].trim();
		if (index === 1 && header.startsWith(ENVIRONMENT_HEADER) && header.slice(ENVIRONMENT_HEADER.length).trim()) {
			index++;
			continue;
		}
		const parsed = parseHunk(lines, index, end, header);
		if (!parsed.ok) return parsed;
		hunks.push(parsed.hunk);
		index = parsed.next;
	}
	return { ok: true, hunks };
}

type HunkParse =
	| { readonly ok: true; readonly hunk: PatchHunk; readonly next: number }
	| { readonly ok: false; readonly error: string };

function parseHunk(lines: readonly string[], index: number, end: number, header: string): HunkParse {
	if (header.startsWith(ADD_HEADER)) {
		return parseAdd(lines, index, end, header.slice(ADD_HEADER.length).trim());
	}
	if (header.startsWith(DELETE_HEADER)) {
		return parseDelete(lines, index, end, header.slice(DELETE_HEADER.length).trim());
	}
	if (header.startsWith(UPDATE_HEADER)) {
		return parseUpdate(lines, index, end, header.slice(UPDATE_HEADER.length).trim());
	}
	return { ok: false, error: invalidHunk(header, index + 1) };
}

function parseAdd(lines: readonly string[], index: number, end: number, path: string): HunkParse {
	const contents: string[] = [];
	let cursor = index + 1;
	while (cursor < end && !isBoundary(lines[cursor].trim())) {
		if (!lines[cursor].startsWith("+")) {
			const line = lines[cursor].trim();
			const reason = `Invalid Add File line for '${path}': expected a line starting with '+', got '${line}'`;
			return { ok: false, error: invalidHunk(line, cursor + 1, reason) };
		}
		// Every + line is a whole line of the file, so a final empty + line is a blank last line.
		contents.push(`${lines[cursor].slice(1)}\n`);
		cursor++;
	}
	return { ok: true, hunk: { type: "add", path, contents: contents.join("") }, next: cursor };
}

function parseDelete(lines: readonly string[], index: number, end: number, path: string): HunkParse {
	const next = index + 1 < end ? lines[index + 1].trim() : undefined;
	if (next !== undefined && !isBoundary(next)) {
		if (next.startsWith("*** ")) return { ok: false, error: invalidHunk(next, index + 2) };
		const reason = `Unexpected line after Delete File '${path}': '${next}'. Delete hunks do not contain body lines`;
		return { ok: false, error: invalidHunk(next, index + 2, reason) };
	}
	return { ok: true, hunk: { type: "delete", path }, next: index + 1 };
}

function parseUpdate(lines: readonly string[], index: number, end: number, path: string): HunkParse {
	let cursor = index + 1;
	let movePath: string | undefined;
	while (lines[cursor]?.trimEnd() === END_OF_FILE) cursor++;
	const move = lines[cursor]?.trimEnd();
	if (move !== undefined && (move === MOVE_HEADER.trimEnd() || move.startsWith(MOVE_HEADER))) {
		movePath = move.slice(MOVE_HEADER.length).trim();
		if (!movePath) {
			const reason = `Move destination for '${path}' must not be empty`;
			return { ok: false, error: invalidHunk(lines[cursor].trim(), cursor + 1, reason) };
		}
		cursor++;
	}
	const parsed = parseUpdateChunks(lines, cursor, end, path, index);
	if (!parsed.ok) return parsed;
	const hunk: PatchHunk = {
		type: "update",
		path,
		chunks: parsed.chunks,
		...(movePath === undefined ? {} : { movePath }),
	};
	return { ok: true, hunk, next: parsed.next };
}

interface MutableChunk {
	oldLines: string[];
	newLines: string[];
	changeContext?: string;
	endOfFile?: boolean;
}

type ChunksParse =
	| { readonly ok: true; readonly chunks: readonly UpdateFileChunk[]; readonly next: number }
	| { readonly ok: false; readonly error: string };

function parseUpdateChunks(
	lines: readonly string[],
	start: number,
	end: number,
	path: string,
	hunk: number,
): ChunksParse {
	const chunks: MutableChunk[] = [];
	let index = start;
	// A chunk that ran to `*** End of File` is closed: only a new @@ marker may follow it.
	let afterEndOfFile = false;
	while (index < end) {
		const line = lines[index];
		const updateLine = line.trimEnd();
		if (afterEndOfFile) {
			if (updateLine === "") {
				index++;
				continue;
			}
			if (isContextMarker(updateLine)) afterEndOfFile = false;
			else if (isBoundary(updateLine)) break;
			else return { ok: false, error: invalidHunk(line, index + 1, contextMarkerExpected(line)) };
		}
		if (updateLine === END_OF_FILE) {
			const last = chunks.at(-1);
			if (last && isEmpty(last)) {
				return { ok: false, error: invalidHunk(updateLine, index + 1, "Update hunk does not contain any lines") };
			}
			if (last) {
				last.endOfFile = true;
				afterEndOfFile = true;
			}
			index++;
			continue;
		}
		if (isBoundary(updateLine)) break;
		if (isContextMarker(updateLine)) {
			const previous = chunks.at(-1);
			if (previous && isEmpty(previous)) {
				return { ok: false, error: invalidHunk(line, index + 1, unexpectedLine(line)) };
			}
			chunks.push({
				oldLines: [],
				newLines: [],
				...(updateLine === "@@" ? {} : { changeContext: updateLine.slice("@@ ".length) }),
			});
			index++;
			continue;
		}
		if (chunks.length === 0) chunks.push({ oldLines: [], newLines: [] });
		const chunk = chunks[chunks.length - 1];
		if (!appendChangeLine(chunk, line)) {
			const reason = isEmpty(chunk) ? unexpectedLine(line) : contextMarkerExpected(line);
			return { ok: false, error: invalidHunk(line, index + 1, reason) };
		}
		index++;
	}
	return finishUpdateChunks(chunks, lines, index, path, hunk);
}

function finishUpdateChunks(
	chunks: readonly MutableChunk[],
	lines: readonly string[],
	index: number,
	path: string,
	hunk: number,
): ChunksParse {
	if (chunks.length === 0) {
		const reason = `Update file hunk for path '${path}' is empty`;
		return { ok: false, error: invalidHunk(lines[hunk].trim(), hunk + 1, reason) };
	}
	const last = chunks[chunks.length - 1];
	if (isEmpty(last)) {
		const line = lines[index].trim();
		const reason = line === END_PATCH ? "Update hunk does not contain any lines" : unexpectedLine(line);
		return { ok: false, error: invalidHunk(line, index + 1, reason) };
	}
	return { ok: true, chunks, next: index };
}

/** Add `line` to `chunk` as a context, removed or added line; false when it is none of those. */
function appendChangeLine(chunk: MutableChunk, line: string): boolean {
	if (line === "" || line.startsWith(" ")) {
		chunk.oldLines.push(line.slice(1));
		chunk.newLines.push(line.slice(1));
		return true;
	}
	if (line.startsWith("-")) {
		chunk.oldLines.push(line.slice(1));
		return true;
	}
	if (line.startsWith("+")) {
		chunk.newLines.push(line.slice(1));
		return true;
	}
	return false;
}

function isEmpty(chunk: MutableChunk): boolean {
	return chunk.oldLines.length === 0 && chunk.newLines.length === 0;
}

function isContextMarker(line: string): boolean {
	return line === "@@" || line.startsWith("@@ ");
}

function isBoundary(line: string): boolean {
	return (
		line === END_PATCH ||
		line.startsWith(ADD_HEADER) ||
		line.startsWith(DELETE_HEADER) ||
		line.startsWith(UPDATE_HEADER)
	);
}

function boundaryError(boundary: "first" | "last"): string {
	return `The ${boundary} line of the patch must be '${boundary === "first" ? BEGIN_PATCH : END_PATCH}'`;
}

const VALID_HEADERS = "'*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'";

function invalidHunk(line: string, lineNumber: number, reason?: string): string {
	if (reason) return `Invalid hunk at line ${lineNumber}: ${reason}`;
	const head = `Invalid hunk at line ${lineNumber}: '${line}' is not a valid hunk header.`;
	return `${head} Valid hunk headers: ${VALID_HEADERS}`;
}

function unexpectedLine(line: string): string {
	return `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`;
}

function contextMarkerExpected(line: string): string {
	return `Expected update hunk to start with a @@ context marker, got: '${line}'`;
}
