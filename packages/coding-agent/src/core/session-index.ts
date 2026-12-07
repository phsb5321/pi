import { constants as bufferConstants } from "buffer";
import { createHash } from "crypto";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "fs";
import type { LabelEntry, SessionEntry, SessionHeader } from "./session-manager.ts";

/**
 * Index plus offsets for one append-only session file.
 *
 * Problem: `SessionManager.open()` reads and parses the whole JSONL file and keeps every parsed
 * entry, so an idle 50 MB transcript costs about 50 MiB of heap before anyone types.
 *
 * Example: a transcript with 20 000 entry lines gets a sidecar `<file>.idx` of 128 bytes, 32 bytes
 * per line and the entry ids. `SessionIndex.open()` reads that sidecar and nothing else. An entry
 * is parsed only when a caller asks for it, with one read at the recorded offset.
 *
 * Solution: stream the file once to record where each line starts and how long it is, with the id,
 * parent and type of each entry. Later opens read the sidecar. A file that only grew is extended
 * from its last line, never scanned again from the start.
 *
 * The sidecar is a cache. It is rebuilt whenever it does not match the file, so a damaged or
 * deleted sidecar costs one scan and no data. The session file is only ever read.
 */

const MAGIC = "pisidx02";
const FORMAT = 2;
const HEADER_BYTES = 128;
const RECORD_BYTES = 32;
const SCAN_BUFFER_BYTES = 1024 * 1024;
/** Lines are decoded one block at a time, so a range read never needs one string for the whole file. */
const MAX_DECODE_BYTES = 4 * 1024 * 1024;

/** Entry types with a one-byte code, answered from the index without parsing the line. */
const ENTRY_TYPES = [
	"message",
	"thinking_level_change",
	"model_change",
	"usage",
	"compaction",
	"branch_summary",
	"custom",
	"custom_message",
	"context_edit",
	"label",
	"session_info",
] as const;
const MESSAGE_TYPE = ENTRY_TYPES.indexOf("message") + 1;
const LABEL_TYPE = ENTRY_TYPES.indexOf("label") + 1;
const SESSION_INFO_TYPE = ENTRY_TYPES.indexOf("session_info") + 1;

/** Message roles with a one-byte code. Another role is OTHER_ROLE and is read from the entry. */
const MESSAGE_ROLES = ["user", "assistant", "toolResult", "system", "custom"] as const;
const OTHER_ROLE = MESSAGE_ROLES.length + 1;
const USER_ROLE = MESSAGE_ROLES.indexOf("user") + 1;
const ASSISTANT_ROLE = MESSAGE_ROLES.indexOf("assistant") + 1;

/** The entry is a root: it has no parent. */
const ROOT = -1;
/** The parent id is not the id of any indexed entry. A branch walk stops before it. */
const UNRESOLVED = -2;

/** What one scanned line is. */
const HEADER = "header";
const ENTRY = "entry";
/** An entry whose id was already indexed. A later line reuses an id. */
const DUPLICATE = "duplicate";
/** Blank, malformed, a non-object, a second header, or a line before the file is a session. */
const SKIPPED = "skipped";

export interface SessionIndexOptions {
	/** Sidecar path. Default: `<file>.idx`. */
	readonly sidecar?: string;
	/** Write the sidecar after a scan. Default: true. `SessionIndex.build()` always writes it. */
	readonly write?: boolean;
}

interface ScanLine {
	readonly offset: number;
	readonly line: Buffer;
	readonly terminated: boolean;
	/** The line is longer than Node can decode. `line` is empty and the line cannot be an entry. */
	readonly tooLong: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isSessionHeader(value: unknown): value is SessionHeader {
	return isRecord(value) && value.type === "session" && typeof value.id === "string";
}

/** Read exactly `buffer.length` bytes at `offset`, or stop at end of file. Returns the byte count. */
function readExact(fd: number, buffer: Buffer, offset: number): number {
	let done = 0;
	while (done < buffer.length) {
		const read = readSync(fd, buffer, done, buffer.length - done, offset + done);
		if (read === 0) break;
		done += read;
	}
	return done;
}

/** Open the file for reading, run `read`, and close it. The index holds no descriptor between calls. */
function withFile<T>(file: string, read: (fd: number) => T): T {
	const fd = openSync(file, "r");
	try {
		return read(fd);
	} finally {
		closeSync(fd);
	}
}

/** SHA-256 of the first `bytes` of the file at `offset`, or null when the file is shorter. */
function hashRange(file: string, offset: number, bytes: number): string | null {
	return withFile(file, (fd) => {
		const line = Buffer.allocUnsafe(bytes);
		return readExact(fd, line, offset) === bytes ? createHash("sha256").update(line).digest("hex") : null;
	});
}

/**
 * Split the file on newline bytes and visit each line that starts at or after `from`.
 * A UTF-8 multibyte sequence never contains 0x0A, so a byte split is also a character split.
 * `line` is valid only during the call. Returns the file size.
 */
function scanLines(file: string, from: number, visit: (scanLine: ScanLine) => void): number {
	const fd = openSync(file, "r");
	try {
		const chunk = Buffer.allocUnsafe(SCAN_BUFFER_BYTES);
		let carry: Buffer | undefined;
		/** The line being carried is longer than Node can decode. Its bytes are dropped until its newline. */
		let overflow = false;
		let lineOffset = from;
		let position = from;
		const emit = (line: Buffer, terminated: boolean): void => {
			visit({ offset: lineOffset, line: overflow ? Buffer.alloc(0) : line, terminated, tooLong: overflow });
			carry = undefined;
			overflow = false;
		};
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, position);
			if (read === 0) break;
			let start = 0;
			// Only the bytes just read are searched, so stale bytes from an earlier read never match.
			for (let nl = chunk.indexOf(10, 0); nl !== -1 && nl < read; nl = chunk.indexOf(10, start)) {
				emit(splice(carry, chunk, start, nl), true);
				start = nl + 1;
				lineOffset = position + start;
			}
			if (start < read && !overflow) {
				const rest = chunk.subarray(start, read);
				if ((carry?.length ?? 0) + rest.length > bufferConstants.MAX_STRING_LENGTH) overflow = true;
				else carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest);
			}
			position += read;
		}
		if (carry !== undefined || overflow) emit(carry ?? Buffer.alloc(0), false);
		return position;
	} finally {
		closeSync(fd);
	}
}

function splice(carry: Buffer | undefined, chunk: Buffer, start: number, end: number): Buffer {
	const part = chunk.subarray(start, end);
	return carry ? Buffer.concat([carry, part]) : part;
}

/** Index of one session file: where each entry line is, and which entry it is. */
export class SessionIndex {
	readonly file: string;
	readonly sidecar: string;

	private readonly write: boolean;
	private headerValue: SessionHeader | null = null;
	private headerAt = 0;
	/** The next parsed line decides whether the file is a session. */
	private expectingHeader = true;
	/** Per entry, in file order. `parents` holds an entry index, ROOT or UNRESOLVED. */
	private readonly offsets: number[] = [];
	private readonly bytes: number[] = [];
	private readonly parents: number[] = [];
	private readonly ids: string[] = [];
	private readonly types: number[] = [];
	private readonly roles: number[] = [];
	private byId = new Map<string, number>();
	private fileBytes = 0;
	/** Offset of the last line when it had no newline, else the file size. */
	private tailStart = 0;
	/** Entries of that last line: 0 or 1. */
	private tailCount = 0;
	/** Bad lines before the open tail, and the total including the open tail. */
	private malformedBeforeTail = 0;
	private malformed = 0;
	/** A scan changed the index since the sidecar was read or written. */
	private dirty = false;

	private constructor(file: string, sidecar: string, options: SessionIndexOptions) {
		this.file = file;
		this.sidecar = sidecar;
		this.write = options.write ?? true;
		if (!this.loadSidecar()) this.scan(0, 0);
	}

	/**
	 * Open the index of `file`. A sidecar that matches the file is used; otherwise the file is
	 * scanned once. The sidecar is written after a scan unless `write` is false. A sidecar that
	 * cannot be written is skipped: it is a cache, and the next open scans again.
	 */
	static open(file: string, options: SessionIndexOptions = {}): SessionIndex {
		const index = new SessionIndex(file, options.sidecar ?? `${file}.idx`, { ...options, write: false });
		if (options.write ?? true) index.saveQuietly();
		return index;
	}

	/** Scan the whole file now, replace the sidecar, and fail if it cannot be written. */
	static build(file: string, options: SessionIndexOptions = {}): SessionIndex {
		const index = new SessionIndex(file, options.sidecar ?? `${file}.idx`, { ...options, write: false });
		index.scan(0, 0);
		index.save();
		return index;
	}

	/**
	 * Remove the sidecar of a transcript that is being deleted, so that deleting the file leaves no
	 * `.idx` behind. Only the sidecar of this exact file is removed; the transcript is left to the caller.
	 */
	static removeSidecar(file: string): void {
		rmSync(`${file}.idx`, { force: true });
	}

	/** The session header, or null when the first parsed line of the file is not one. */
	get header(): SessionHeader | null {
		return this.headerValue;
	}

	/** True when the file is a pi session. A file that is not one has no entries here either. */
	get isSession(): boolean {
		return this.headerValue !== null;
	}

	/** Number of entries, which excludes the header line. Same count as `SessionManager.getEntries()`. */
	get size(): number {
		return this.offsets.length;
	}

	/** Id of the last entry in file order, as `SessionManager` picks its leaf. */
	get leafId(): string | null {
		return this.ids.at(-1) ?? null;
	}

	/** Bytes of the file that the index covers. Equal to the file size while nobody appends. */
	get indexedBytes(): number {
		return this.fileBytes;
	}

	/** True when the last line of the file has no newline, so a writer stopped inside it or is still writing. */
	get hasOpenTail(): boolean {
		return this.tailStart < this.fileBytes;
	}

	/** Lines that did not parse as a JSON object. The session loader skips them too. */
	get malformedLines(): number {
		return this.malformed;
	}

	/** Size of the sidecar in bytes. */
	get sidecarBytes(): number {
		const headerBytes = this.headerValue ? Buffer.byteLength(JSON.stringify(this.headerValue)) : 0;
		let idBytes = 0;
		for (const id of this.ids) idBytes += Buffer.byteLength(id);
		return HEADER_BYTES + headerBytes + idBytes + this.size * RECORD_BYTES;
	}

	/** File-order index of the entry with this id, or -1. With duplicate ids the last one wins. */
	indexOf(id: string): number {
		return this.byId.get(id) ?? -1;
	}

	idAt(index: number): string {
		return this.ids[index];
	}

	/** Entry type. The line is parsed only for a type outside the built-in list. */
	typeAt(index: number): string {
		const code = this.types[index];
		return code === 0 ? this.readEntry(index).type : ENTRY_TYPES[code - 1];
	}

	/** Message role, or an empty string for an entry that is not a message. */
	roleAt(index: number): string {
		const code = this.roles[index];
		if (code === 0) return "";
		if (code !== OTHER_ROLE) return MESSAGE_ROLES[code - 1];
		const entry = this.readEntry(index);
		return entry.type === "message" && typeof entry.message.role === "string" ? entry.message.role : "";
	}

	isUserMessage(index: number): boolean {
		return this.hasRole(index, USER_ROLE, "user");
	}

	isAssistantMessage(index: number): boolean {
		return this.hasRole(index, ASSISTANT_ROLE, "assistant");
	}

	private hasRole(index: number, code: number, role: string): boolean {
		return this.roles[index] === code || (this.roles[index] === OTHER_ROLE && this.roleAt(index) === role);
	}

	/** True when any entry is a user or assistant message, as `SessionManager` decides to create a file. */
	hasConversation(): boolean {
		for (let i = 0; i < this.size; i++) {
			const code = this.roles[i];
			if (code === USER_ROLE || code === ASSISTANT_ROLE) return true;
			// A message with a role outside the built-in list can only be told apart by reading it.
			if (code === OTHER_ROLE) {
				const role = this.roleAt(i);
				if (role === "user" || role === "assistant") return true;
			}
		}
		return false;
	}

	/** File-order indices of the session_info entries, newest first. */
	sessionInfoIndices(): number[] {
		const found: number[] = [];
		for (let i = this.size - 1; i >= 0; i--) {
			if (this.types[i] === SESSION_INFO_TYPE) found.push(i);
		}
		return found;
	}

	/**
	 * Indices of the entries on the path from the root to `from`, in file order. Default `from`: the leaf.
	 * An entry whose parent id is unknown ends the path there.
	 */
	branchIndices(from: number = this.size - 1): number[] {
		const path: number[] = [];
		const seen = new Set<number>();
		for (let current = from; current >= 0 && !seen.has(current); current = this.parents[current]) {
			seen.add(current);
			path.push(current);
		}
		return path.reverse();
	}

	/** Parse one entry. */
	readEntry(index: number): SessionEntry {
		return this.readRange(index, index + 1)[0];
	}

	/**
	 * Parse the entries from `start` inclusive to `end` exclusive. Neighbouring lines are read and
	 * decoded one block at a time. Throws when the file is shorter than the index says.
	 */
	readRange(start: number, end: number): SessionEntry[] {
		const first = Math.max(0, start);
		const last = Math.min(this.size, end);
		if (first >= last) return [];
		return withFile(this.file, (fd) => {
			const entries: SessionEntry[] = [];
			let index = first;
			while (index < last) {
				let stop = index + 1;
				while (
					stop < last &&
					this.offsets[stop - 1] + this.bytes[stop - 1] + 1 === this.offsets[stop] &&
					this.offsets[stop] + this.bytes[stop] - this.offsets[index] <= MAX_DECODE_BYTES
				) {
					stop++;
				}
				const block = Buffer.allocUnsafe(this.offsets[stop - 1] + this.bytes[stop - 1] - this.offsets[index]);
				const read = readExact(fd, block, this.offsets[index]);
				// The lines of one block are contiguous, so each newline in it separates two entries.
				const lines = block.toString("utf8", 0, read).split("\n");
				if (read !== block.length || lines.length !== stop - index) {
					throw new Error(`Session file changed while it was read: ${this.file}`);
				}
				for (const line of lines) entries.push(JSON.parse(line) as SessionEntry);
				index = stop;
			}
			return entries;
		});
	}

	/** Parse the last `count` entries. */
	readTail(count: number): SessionEntry[] {
		return this.readRange(this.size - count, this.size);
	}

	/** Parse every entry in file order. Same list as `SessionManager.open(file).getEntries()` for a current-version file. */
	readAll(): SessionEntry[] {
		return this.readRange(0, this.size);
	}

	/**
	 * The latest label entry for each target, applied in file order, as `SessionManager` resolves them.
	 * A cleared label has no entry here.
	 */
	readLabels(): Map<string, LabelEntry> {
		const labels = new Map<string, LabelEntry>();
		for (let i = 0; i < this.size; i++) {
			if (this.types[i] !== LABEL_TYPE) continue;
			const entry = this.readEntry(i);
			if (entry.type !== "label" || typeof entry.targetId !== "string") continue;
			if (entry.label) labels.set(entry.targetId, entry);
			else labels.delete(entry.targetId);
		}
		return labels;
	}

	/** Index bytes appended since the last scan. A file that shrank is scanned again in full. */
	refresh(): void {
		if (statSync(this.file).size === this.fileBytes) return;
		this.scanFromLastLine();
	}

	private saveQuietly(): void {
		if (!this.dirty) return;
		try {
			this.save();
		} catch {
			// The sidecar is a cache. Without it the next open scans the file again.
		}
	}

	private scanFromLastLine(): void {
		if (statSync(this.file).size < this.fileBytes || this.headerValue === null) this.scan(0, 0);
		else this.scan(this.tailStart, this.tailCount);
	}

	/** Write the sidecar. */
	save(): void {
		const headerLine = this.headerValue ? Buffer.from(JSON.stringify(this.headerValue), "utf8") : Buffer.alloc(0);
		const ids = Buffer.from(this.ids.join(""), "utf8");
		const out = Buffer.alloc(HEADER_BYTES + headerLine.length + ids.length + this.size * RECORD_BYTES);
		const stats = statSync(this.file, { bigint: true });
		out.write(MAGIC, 0, "ascii");
		out.writeUInt32LE(FORMAT, 8);
		out.writeUInt32LE(this.headerAt, 12);
		out.writeBigUInt64LE(BigInt(headerLine.length), 16);
		out.writeBigUInt64LE(BigInt(this.fileBytes), 24);
		out.writeBigUInt64LE(BigInt(this.tailStart), 32);
		out.writeUInt32LE(this.tailCount, 40);
		out.writeUInt32LE(this.size, 44);
		out.writeUInt32LE(this.malformed, 48);
		out.writeUInt32LE(ids.length, 52);
		out.writeUInt32LE(this.malformedBeforeTail, 56);
		out.write(createHash("sha256").update(headerLine).digest("hex"), 64, "hex");
		out.writeBigUInt64LE(BigInt.asUintN(64, stats.mtimeNs), 96);
		out.writeBigUInt64LE(BigInt(stats.size), 104);
		headerLine.copy(out, HEADER_BYTES);
		ids.copy(out, HEADER_BYTES + headerLine.length);
		let idStart = 0;
		for (let i = 0; i < this.size; i++) {
			const at = HEADER_BYTES + headerLine.length + ids.length + i * RECORD_BYTES;
			out.writeBigUInt64LE(BigInt(this.offsets[i]), at);
			out.writeUInt32LE(this.bytes[i], at + 8);
			out.writeInt32LE(this.parents[i], at + 12);
			out.writeUInt32LE(idStart, at + 16);
			const idBytes = Buffer.byteLength(this.ids[i]);
			out.writeUInt32LE(idBytes, at + 20);
			out.writeUInt8(this.types[i], at + 24);
			out.writeUInt8(this.roles[i], at + 25);
			out.writeUInt16LE(0, at + 26);
			idStart += idBytes;
		}
		const temporary = `${this.sidecar}.${process.pid}.tmp`;
		writeFileSync(temporary, out);
		renameSync(temporary, this.sidecar);
		this.dirty = false;
	}

	/**
	 * Read a sidecar that fits the file. Returns false when there is none: wrong magic or layout,
	 * longer than the file, or written for another header line (the file was rewritten in place).
	 */
	private loadSidecar(): boolean {
		if (!existsSync(this.sidecar)) return false;
		const buffer = readFileSync(this.sidecar);
		if (buffer.length < HEADER_BYTES || buffer.toString("ascii", 0, 8) !== MAGIC) return false;
		if (buffer.readUInt32LE(8) !== FORMAT) return false;
		const headerBytes = Number(buffer.readBigUInt64LE(16));
		const fileBytes = Number(buffer.readBigUInt64LE(24));
		const tailStart = Number(buffer.readBigUInt64LE(32));
		const tailCount = buffer.readUInt32LE(40);
		const count = buffer.readUInt32LE(44);
		const idBytes = buffer.readUInt32LE(52);
		const idsAt = HEADER_BYTES + headerBytes;
		const recordsAt = idsAt + idBytes;
		if (buffer.length !== recordsAt + count * RECORD_BYTES || fileBytes > statSync(this.file).size) return false;
		if (headerBytes > bufferConstants.MAX_STRING_LENGTH) return false;
		const header: unknown = JSON.parse(buffer.toString("utf8", HEADER_BYTES, idsAt));
		if (!isSessionHeader(header)) return false;
		const stats = statSync(this.file, { bigint: true });
		// Same bytes and modification time: nothing was appended or rewritten since the sidecar.
		// Otherwise the header line must still hash to the stored value, which every rewrite changes.
		if (
			BigInt(fileBytes) !== stats.size ||
			buffer.readBigUInt64LE(96) !== BigInt.asUintN(64, stats.mtimeNs) ||
			buffer.readBigUInt64LE(104) !== stats.size
		) {
			const hash = hashRange(this.file, buffer.readUInt32LE(12), headerBytes);
			if (hash !== buffer.toString("hex", 64, 96)) return false;
		}
		const ids = buffer.toString("utf8", idsAt, recordsAt);
		this.headerValue = header;
		this.headerAt = buffer.readUInt32LE(12);
		this.expectingHeader = false;
		this.fileBytes = fileBytes;
		this.tailStart = tailStart;
		this.tailCount = tailCount;
		this.malformed = buffer.readUInt32LE(48);
		this.malformedBeforeTail = buffer.readUInt32LE(56);
		for (let i = 0; i < count; i++) {
			const at = recordsAt + i * RECORD_BYTES;
			const idStart = buffer.readUInt32LE(at + 16);
			const id = ids.slice(idStart, idStart + buffer.readUInt32LE(at + 20));
			this.offsets.push(Number(buffer.readBigUInt64LE(at)));
			this.bytes.push(buffer.readUInt32LE(at + 8));
			this.parents.push(buffer.readInt32LE(at + 12));
			this.ids.push(id);
			this.byId.set(id, i);
			this.types.push(buffer.readUInt8(at + 24));
			this.roles.push(buffer.readUInt8(at + 25));
		}
		this.refresh();
		return true;
	}

	/** Index the lines from `from`, replacing the last `drop` entries. */
	private scan(from: number, drop: number): void {
		// A scan from the start replaces every entry; a scan from the last line replaces only the open tail.
		this.truncate(from === 0 ? 0 : this.size - drop);
		const start = this.size;
		const parentIds: unknown[] = [];
		const state = { malformed: 0 };
		let lastOffset = -1;
		let lastTerminated = true;
		let lastLineIsEntry = false;
		let lastLineIsMalformed = false;
		let duplicateId = false;
		this.dirty = true;
		this.fileBytes = scanLines(this.file, from, (scanLine) => {
			const malformedBefore = state.malformed;
			const kind = this.accept(scanLine, parentIds, state);
			lastOffset = scanLine.offset;
			lastTerminated = scanLine.terminated;
			lastLineIsEntry = kind === ENTRY || kind === DUPLICATE;
			lastLineIsMalformed = state.malformed > malformedBefore;
			duplicateId ||= kind === DUPLICATE;
		});
		if (duplicateId && from > 0) {
			// A reused id changes which entry earlier parents resolve to, as a full reload would see.
			this.scan(0, 0);
			return;
		}
		if (this.headerValue === null) this.truncate(0);
		for (let i = start; i < this.size; i++) {
			const parentId = parentIds[i - start];
			this.parents[i] = typeof parentId === "string" && parentId ? (this.byId.get(parentId) ?? UNRESOLVED) : ROOT;
		}
		const openTail = lastOffset >= 0 && !lastTerminated;
		this.tailStart = openTail ? lastOffset : this.fileBytes;
		this.tailCount = openTail && lastLineIsEntry ? 1 : 0;
		// The open tail is read again by the next pass, so its bad line is counted only there.
		const tailMalformed = openTail && lastLineIsMalformed ? 1 : 0;
		this.malformedBeforeTail += state.malformed - tailMalformed;
		this.malformed = this.malformedBeforeTail + tailMalformed;
	}

	/** Record one line and say what it is. The header is kept, blank and bad lines are skipped. */
	private accept(scanLine: ScanLine, parentIds: unknown[], state: { malformed: number }): string {
		if (scanLine.tooLong) {
			state.malformed++;
			return SKIPPED;
		}
		const text = scanLine.line.toString("utf8");
		if (!text.trim()) return SKIPPED;
		let entry: unknown;
		try {
			entry = JSON.parse(text);
		} catch {
			state.malformed++;
			return SKIPPED;
		}
		if (!isRecord(entry)) {
			state.malformed++;
			return SKIPPED;
		}
		if (this.expectingHeader) {
			// The first parsed line decides: a header, or a file the session loader reads as empty.
			this.expectingHeader = false;
			if (!isSessionHeader(entry)) return SKIPPED;
			this.headerValue = entry;
			this.headerAt = scanLine.offset;
			return HEADER;
		}
		if (this.headerValue === null || entry.type === "session") return SKIPPED;
		const id = typeof entry.id === "string" ? entry.id : "";
		const type =
			typeof entry.type === "string" ? ENTRY_TYPES.indexOf(entry.type as (typeof ENTRY_TYPES)[number]) + 1 : 0;
		const message = type === MESSAGE_TYPE && isRecord(entry.message) ? entry.message : undefined;
		const knownRole =
			typeof message?.role === "string" ? MESSAGE_ROLES.indexOf(message.role as (typeof MESSAGE_ROLES)[number]) : -1;
		const role = knownRole >= 0 ? knownRole + 1 : message ? OTHER_ROLE : 0;
		const duplicate = this.byId.has(id);
		this.offsets.push(scanLine.offset);
		this.bytes.push(scanLine.line.length);
		this.parents.push(ROOT);
		this.ids.push(id);
		this.types.push(type);
		this.roles.push(role);
		this.byId.set(id, this.size - 1);
		parentIds.push(entry.parentId);
		return duplicate ? DUPLICATE : ENTRY;
	}

	/** Drop the last `count` entries. A count of 0 also forgets the header. */
	private truncate(count: number): void {
		if (count === this.size) return;
		if (count === 0) {
			this.headerValue = null;
			this.headerAt = 0;
			this.expectingHeader = true;
			this.malformedBeforeTail = 0;
			this.malformed = 0;
			this.tailStart = 0;
			this.tailCount = 0;
		}
		this.byId = new Map();
		for (let i = 0; i < count; i++) this.byId.set(this.ids[i], i);
		this.offsets.length = count;
		this.bytes.length = count;
		this.parents.length = count;
		this.ids.length = count;
		this.types.length = count;
		this.roles.length = count;
	}
}
