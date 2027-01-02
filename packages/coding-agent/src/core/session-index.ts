import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import {
	buildSessionProjection,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	type SessionHeader,
	type SessionProjection,
	separateReusedIds,
} from "./session-manager.ts";

/**
 * Index plus offsets for one append-only session file.
 *
 * Problem: `SessionManager.open()` reads and parses the whole JSONL file and keeps every parsed
 * entry, so an idle 50 MB transcript costs about 50 MiB of heap before anyone types.
 *
 * Example: a transcript with 20 000 entry lines gets a sidecar `<file>.idx` with 32 bytes per line
 * plus the entry ids. `SessionIndex.open()` verifies that table against the raw bytes. An entry is parsed
 * only when a caller asks for it, with one read at the recorded offset.
 *
 * Solution: stream the file once to record where each line starts and how long it is, with the id,
 * parent and type of each entry. Later opens read the sidecar. A verified append needs JSON parsing
 * only from the last unfinished line.
 *
 * The sidecar is a cache. It is rebuilt whenever it does not match the file, so a damaged or
 * deleted sidecar costs one scan and no data. The session file is only ever read.
 */

const MAGIC = "pisidx01";
const FORMAT = 3;
const CHECKSUM_BYTES = 64;
const HEADER_BYTES = 64;
const RECORD_BYTES = 32;
const SCAN_BUFFER_BYTES = 1024 * 1024;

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

/** Message roles with a one-byte code. Another role is OTHER_ROLE and is read from the entry. */
const MESSAGE_ROLES = ["user", "assistant", "toolResult", "system", "custom"] as const;
const OTHER_ROLE = MESSAGE_ROLES.length + 1;

/** The line had no newline when it was indexed, so a later append can extend it. */
const FLAG_UNTERMINATED = 1;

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
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isSessionHeader(value: unknown): value is SessionHeader {
	return isRecord(value) && value.type === "session" && typeof value.id === "string";
}

/** A live descriptor is one snapshot. A pathname may be rebound even if its length and mtime don't change. */
export function sessionRevision(file: string | number): string {
	const stat = typeof file === "number" ? fstatSync(file, { bigint: true }) : statSync(file, { bigint: true });
	// Exclude ctimeNs: chmod/chown change ctime without touching transcript bytes (F6 must not reopen on chmod).
	// A same-content replacement via rename has a new inode (stat.ino), so replacement custody is still caught.
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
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

/**
 * Split the file on newline bytes and visit each line that starts at or after `from`.
 * A UTF-8 multibyte sequence never contains 0x0A, so a byte split is also a character split.
 * `line` is valid only during the call. Returns the file size.
 */
function scanLines(fd: number, from: number, visit: (scanLine: ScanLine) => void): number {
	const chunk = Buffer.allocUnsafe(SCAN_BUFFER_BYTES);
	let carry: Buffer | undefined;
	let lineOffset = from;
	let position = from;
	for (;;) {
		const read = readSync(fd, chunk, 0, chunk.length, position);
		if (read === 0) break;
		let start = 0;
		// Only the bytes just read are searched, so stale bytes from an earlier read never match.
		for (let nl = chunk.indexOf(10, 0); nl !== -1 && nl < read; nl = chunk.indexOf(10, start)) {
			visit({ offset: lineOffset, line: splice(carry, chunk, start, nl), terminated: true });
			carry = undefined;
			start = nl + 1;
			lineOffset = position + start;
		}
		if (start < read) {
			const rest = chunk.subarray(start, read);
			carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest);
		}
		position += read;
	}
	if (carry !== undefined) visit({ offset: lineOffset, line: carry, terminated: false });
	return position;
}

function splice(carry: Buffer | undefined, chunk: Buffer, start: number, end: number): Buffer {
	const part = chunk.subarray(start, end);
	return carry ? Buffer.concat([carry, part]) : part;
}

/** Index of one session file: where each entry line is, and which entry it is. */
export class SessionIndex {
	readonly file: string;
	readonly sidecar: string;

	private readonly fd: number;
	private readonly revision: string;
	private closed = false;
	private needsRepair = false;
	private repaired: SessionEntry[] | undefined;
	private readonly write: boolean;
	private headerValue: SessionHeader | null = null;
	private headerAt = 0;
	/** The next parsed line decides whether the file is a session. */
	private expectingHeader = true;
	private loadedFromSidecar = false;
	/** Per entry, in file order. `parents` holds an entry index, ROOT or UNRESOLVED. */
	private readonly offsets: number[] = [];
	private readonly bytes: number[] = [];
	private readonly parents: number[] = [];
	private readonly ids: string[] = [];
	private readonly types: number[] = [];
	private readonly roles: number[] = [];
	private readonly flags: number[] = [];
	private readonly byId = new Map<string, number>();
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

	private constructor(file: string, sidecar: string, options: SessionIndexOptions, rebuild = false) {
		this.file = file;
		this.sidecar = sidecar;
		this.write = options.write ?? true;
		this.fd = openSync(file, "r");
		try {
			this.revision = sessionRevision(this.fd);
			const size = fstatSync(this.fd).size;
			this.loadedFromSidecar = !rebuild && this.loadSidecar(size);
			if (!this.loadedFromSidecar) this.scan(0, 0);
			else if (this.fileBytes < size) {
				// Re-read the header too if dropping the open line would leave no entries.
				if (this.size <= this.tailCount || this.needsRepair) this.scan(0, 0);
				else this.scan(this.tailStart, this.tailCount);
			}
			this.assertCurrent();
			if (this.byId.size !== this.size || this.parents.some((parent, i) => parent === UNRESOLVED || parent >= i)) {
				this.needsRepair = true;
			}
			if (rebuild || (this.write && this.dirty && this.isSession)) this.save();
			if (this.needsRepair) {
				// Rare non-canonical histories need the same link repair as SessionManager, including label and cut targets.
				const entries = this.readAll();
				separateReusedIds(entries);
				this.repaired = entries;
				this.byId.clear();
				entries.forEach((entry, i) => {
					this.ids[i] = entry.id;
					this.byId.set(entry.id, i);
				});
				entries.forEach((entry, i) => {
					this.parents[i] = entry.parentId ? (this.byId.get(entry.parentId) ?? UNRESOLVED) : ROOT;
				});
			}
		} catch (error) {
			closeSync(this.fd);
			throw error;
		}
	}

	/**
	 * Open the index of `file`. A sidecar that matches the file is used; otherwise the file is
	 * scanned once. The sidecar is written after a scan unless `write` is false.
	 */
	static open(file: string, options: SessionIndexOptions = {}): SessionIndex {
		return new SessionIndex(file, options.sidecar ?? `${file}.idx`, options);
	}

	/** Scan the whole file now and replace the sidecar. */
	static build(file: string, options: SessionIndexOptions = {}): SessionIndex {
		return new SessionIndex(file, options.sidecar ?? `${file}.idx`, options, true);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		closeSync(this.fd);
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

	/** Lines that did not parse as a JSON object. The session loader skips them too. */
	get malformedLines(): number {
		return this.malformed;
	}

	/** Size of the sidecar in bytes. */
	get sidecarBytes(): number {
		const headerLine = this.headerValue
			? Buffer.byteLength(JSON.stringify({ h: this.headerValue, r: this.revision }), "utf8")
			: 0;
		const headerBytes = headerLine;
		let idBytes = 0;
		for (const id of this.ids) idBytes += Buffer.byteLength(JSON.stringify(id), "utf8");
		return HEADER_BYTES + headerBytes + idBytes + this.size * RECORD_BYTES + CHECKSUM_BYTES;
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

	private hasRole(index: number, role: (typeof MESSAGE_ROLES)[number]): boolean {
		const code = this.roles[index];
		return code === MESSAGE_ROLES.indexOf(role) + 1 || (code === OTHER_ROLE && this.roleAt(index) === role);
	}

	isUserMessage(index: number): boolean {
		return this.hasRole(index, "user");
	}

	isAssistantMessage(index: number): boolean {
		return this.hasRole(index, "assistant");
	}

	/** Indices of the entries on the path from the root to `from`, in file order. Default `from`: the leaf. */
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
		if (this.closed) throw new Error("Session index is closed");
		if (this.repaired) {
			this.assertCurrent();
			return this.repaired[index];
		}
		const line = Buffer.allocUnsafe(this.bytes[index]);
		if (readExact(this.fd, line, this.offsets[index]) !== line.length) throw new Error("Session changed during read");
		this.assertCurrent();
		return JSON.parse(line.toString("utf8")) as SessionEntry;
	}

	/** Parse the entries from `start` inclusive to `end` exclusive. Neighbouring lines are read together. */
	readRange(start: number, end: number): SessionEntry[] {
		const first = Math.max(0, start);
		const last = Math.min(this.size, end);
		if (this.closed) throw new Error("Session index is closed");
		if (this.repaired || first >= last) {
			this.assertCurrent();
			return this.repaired?.slice(first, Math.max(0, last)) ?? [];
		}
		const entries: SessionEntry[] = [];
		let index = first;
		while (index < last) {
			let stop = index + 1;
			while (stop < last && this.offsets[stop - 1] + this.bytes[stop - 1] + 1 === this.offsets[stop]) stop++;
			const block = Buffer.allocUnsafe(this.offsets[stop - 1] + this.bytes[stop - 1] - this.offsets[index]);
			const read = readExact(this.fd, block, this.offsets[index]);
			if (read !== block.length) throw new Error("Session changed during read");
			this.assertCurrent();
			let cursor = 0;
			for (let i = index; i < stop; i++) {
				const lineEnd = Math.min(cursor + this.bytes[i], read);
				entries.push(JSON.parse(block.toString("utf8", cursor, lineEnd)) as SessionEntry);
				cursor += this.bytes[i] + 1;
			}
			index = stop;
		}
		return entries;
	}

	/** Parse the last `count` entries. */
	readTail(count: number): SessionEntry[] {
		return this.readRange(this.size - count, this.size);
	}

	/** Parse every entry in file order. Same list as `SessionManager.open(file).getEntries()` for a current-version file. */
	readAll(): SessionEntry[] {
		return this.readRange(0, this.size);
	}

	/** Project the selected branch, keeping every uncompacted message. A checkpoint limits messages, not settings. */
	readProjection(from = this.size - 1): SessionProjection {
		this.assertCurrent();
		// A writer may be halfway through the final line. Like the full reader, use the complete entries.
		if (this.header?.version !== CURRENT_SESSION_VERSION || this.malformedBeforeTail || this.byId.has("")) {
			throw new Error("Session projection requires a complete current-version transcript");
		}
		if (from === -1 && !this.size) return buildSessionProjection([], null);
		if (from < 0 || from >= this.size || !Number.isInteger(from)) throw new RangeError("Unknown session leaf");
		const path = this.branchIndices(from);
		if (this.parents[path[0]] !== ROOT) {
			throw new Error("Unresolved session ancestry");
		}
		const cut = path.findLastIndex((at) => this.typeAt(at) === "compaction");
		let start = 0;
		if (cut >= 0) {
			const checkpoint = this.readEntry(path[cut]);
			if (checkpoint.type !== "compaction") throw new Error("Invalid compaction index");
			start = path.indexOf(this.indexOf(checkpoint.firstKeptEntryId));
			if (start < 0 || start > cut) throw new Error("Unresolved compaction anchor");
		}
		// A repaired, acyclic branch can have a forward parent. Its entries are already resident.
		if (this.repaired) return buildSessionProjection(this.repaired, this.idAt(from));
		const entries =
			from - path[start] + 1 === path.length - start
				? this.readRange(path[start], from + 1)
				: path.slice(start).map((at) => this.readEntry(at));
		const projection = buildSessionProjection(entries, this.idAt(from));
		let needLevel = !entries.some((entry) => entry.type === "thinking_level_change");
		for (let i = start - 1; i >= 0 && (needLevel || !projection.model); i--) {
			const at = path[i];
			const type = this.typeAt(at);
			if (needLevel && type === "thinking_level_change") {
				const entry = this.readEntry(at);
				if (entry.type === "thinking_level_change") projection.thinkingLevel = entry.thinkingLevel;
				needLevel = false;
			} else if (!projection.model && (type === "model_change" || this.isAssistantMessage(at))) {
				projection.model = buildSessionProjection([this.readEntry(at)]).model;
			}
		}
		return projection;
	}

	/** Entry id to label, applied in file order, as `SessionManager.getLabel()` resolves them. */
	readLabels(): Map<string, string> {
		this.assertCurrent();
		const labels = new Map<string, string>();
		for (let i = 0; i < this.size; i++) {
			if (this.types[i] !== LABEL_TYPE) continue;
			const entry = this.readEntry(i);
			if (entry.type !== "label" || typeof entry.targetId !== "string") continue;
			if (entry.label) labels.set(entry.targetId, entry.label);
			else labels.delete(entry.targetId);
		}
		return labels;
	}

	/** Metadata describes the last snapshot. Replace it only after the new descriptor and table agree. */
	refresh(): void {
		if (this.closed) throw new Error("Session index is closed");
		if (sessionRevision(this.file) === this.revision) return;
		const fresh = SessionIndex.open(this.file, { sidecar: this.sidecar, write: this.write });
		this.close();
		Object.assign(this, fresh);
	}

	private assertCurrent(): void {
		if (this.closed) throw new Error("Session index is closed");
		if (sessionRevision(this.fd) !== this.revision || sessionRevision(this.file) !== this.revision) {
			throw new Error("Session changed on disk; refresh the index");
		}
	}

	/** Write the sidecar. */
	save(): void {
		this.assertCurrent();
		const headerLine = this.headerValue
			? Buffer.from(JSON.stringify({ h: this.headerValue, r: this.revision }), "utf8")
			: Buffer.alloc(0);
		const idParts = this.ids.map((id) => Buffer.from(JSON.stringify(id), "utf8"));
		const ids = Buffer.concat(idParts);
		if (existsSync(this.sidecar) && sessionRevision(this.sidecar) === this.revision) {
			throw new Error("Sidecar must not be the session file");
		}
		const out = Buffer.alloc(this.sidecarBytes);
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
		out[60] = Number(this.needsRepair);
		headerLine.copy(out, HEADER_BYTES);
		ids.copy(out, HEADER_BYTES + headerLine.length);
		let idStart = 0;
		for (let i = 0; i < this.size; i++) {
			const at = HEADER_BYTES + headerLine.length + ids.length + i * RECORD_BYTES;
			out.writeBigUInt64LE(BigInt(this.offsets[i]), at);
			out.writeUInt32LE(this.bytes[i], at + 8);
			out.writeInt32LE(this.parents[i], at + 12);
			out.writeUInt32LE(idStart, at + 16);
			const idLen = idParts[i].length;
			out.writeUInt32LE(idLen, at + 20);
			out.writeUInt8(this.types[i], at + 24);
			out.writeUInt8(this.roles[i], at + 25);
			out.writeUInt16LE(this.flags[i], at + 26);
			idStart += idLen;
		}
		createHash("sha512")
			.update(out.subarray(0, -CHECKSUM_BYTES))
			.digest()
			.copy(out, out.length - CHECKSUM_BYTES);
		this.assertCurrent();
		const temporary = `${this.sidecar}.${randomUUID()}.tmp`;
		const fd = openSync(temporary, "wx", 0o600);
		try {
			try {
				writeFileSync(fd, out);
			} finally {
				closeSync(fd);
			}
			this.assertCurrent();
			renameSync(temporary, this.sidecar);
		} catch (error) {
			unlinkSync(temporary);
			throw error;
		}
		this.dirty = false;
	}

	/** Read a sidecar that matches the file. Returns false when there is none. */
	private loadSidecar(fileSize: number): boolean {
		let buffer: Buffer;
		try {
			buffer = readFileSync(this.sidecar);
		} catch {
			return false;
		}
		if (buffer.length < HEADER_BYTES || buffer.toString("ascii", 0, 8) !== MAGIC) return false;
		if (buffer.readUInt32LE(8) !== FORMAT) return false;
		const headerBytes = Number(buffer.readBigUInt64LE(16));
		const fileBytes = Number(buffer.readBigUInt64LE(24));
		const tailStart = Number(buffer.readBigUInt64LE(32));
		const tailCount = buffer.readUInt32LE(40);
		const count = buffer.readUInt32LE(44);
		const malformed = buffer.readUInt32LE(48);
		const malformedBeforeTail = buffer.readUInt32LE(56);
		const idBytes = buffer.readUInt32LE(52);
		const idsAt = HEADER_BYTES + headerBytes;
		const recordsAt = idsAt + idBytes;
		if (!headerBytes || buffer.length !== recordsAt + count * RECORD_BYTES + CHECKSUM_BYTES || fileBytes > fileSize)
			return false;
		if (
			!createHash("sha512")
				.update(buffer.subarray(0, -CHECKSUM_BYTES))
				.digest()
				.equals(buffer.subarray(-CHECKSUM_BYTES))
		)
			return false;
		const rawMeta: unknown = JSON.parse(buffer.toString("utf8", HEADER_BYTES, idsAt));
		if (!isRecord(rawMeta) || !isSessionHeader((rawMeta as { h?: unknown }).h)) return false;
		const rev = (rawMeta as { r?: unknown }).r;
		// Exact match on (dev, ino, size, mtimeNs) means this sidecar was written for this exact fd state:
		// the same invariant assertCurrent() checks on every read. No 50 MB data re-read needed.
		if (typeof rev !== "string" || rev !== this.revision) return false;
		const header = (rawMeta as { h: SessionHeader }).h;
		this.needsRepair = buffer[60] === 1;
		const ids = buffer.subarray(idsAt, recordsAt);
		this.headerValue = header;
		this.headerAt = buffer.readUInt32LE(12);
		this.expectingHeader = false;
		this.fileBytes = fileBytes;
		this.tailStart = tailStart;
		this.tailCount = tailCount;
		this.malformed = malformed;
		this.malformedBeforeTail = malformedBeforeTail;
		for (let i = 0; i < count; i++) {
			const at = recordsAt + i * RECORD_BYTES;
			const idStart = buffer.readUInt32LE(at + 16);
			const idLen = buffer.readUInt32LE(at + 20);
			if (idStart + idLen > idBytes) return false;
			let id: string;
			try {
				const parsed: unknown = JSON.parse(ids.toString("utf8", idStart, idStart + idLen));
				if (typeof parsed !== "string") return false;
				id = parsed;
			} catch {
				return false;
			}
			this.offsets.push(Number(buffer.readBigUInt64LE(at)));
			this.bytes.push(buffer.readUInt32LE(at + 8));
			this.parents.push(buffer.readInt32LE(at + 12));
			this.ids.push(id);
			this.byId.set(id, i);
			this.types.push(buffer.readUInt8(at + 24));
			this.roles.push(buffer.readUInt8(at + 25));
			this.flags.push(buffer.readUInt16LE(at + 26));
		}
		return true;
	}

	/** Index the lines from `from`, replacing the last `drop` entries. */
	private scan(from: number, drop: number): void {
		this.truncate(from === 0 ? 0 : this.size - drop);
		const start = this.size;
		const parentIds: unknown[] = [];
		const state = { malformed: 0 };
		this.dirty = true;
		let lastOffset = -1;
		let lastTerminated = true;
		let lastLineIsEntry = false;
		let lastLineIsMalformed = false;
		let duplicateId = false;
		this.fileBytes = scanLines(this.fd, from, (scanLine) => {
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
		this.flags.push(scanLine.terminated ? 0 : FLAG_UNTERMINATED);
		this.byId.set(id, this.size - 1);
		parentIds.push(entry.parentId);
		return duplicate ? DUPLICATE : ENTRY;
	}

	/** Keep the first `count` entries. A count of 0 also forgets the header. */
	private truncate(count: number): void {
		for (let i = this.size - 1; i >= count; i--) {
			if (this.byId.get(this.ids[i]) === i) this.byId.delete(this.ids[i]);
		}
		this.offsets.length = count;
		this.bytes.length = count;
		this.parents.length = count;
		this.ids.length = count;
		this.types.length = count;
		this.roles.length = count;
		this.flags.length = count;
		if (count === 0) {
			this.needsRepair = false;
			this.loadedFromSidecar = false;
			this.headerValue = null;
			this.headerAt = 0;
			this.expectingHeader = true;
			this.malformedBeforeTail = 0;
			this.malformed = 0;
			this.tailStart = 0;
			this.tailCount = 0;
		}
	}
}
