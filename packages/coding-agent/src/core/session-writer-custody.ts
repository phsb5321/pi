// Linux cooperative transcript custody, held by an open file description rather than a resident helper.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fdatasyncSync,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute } from "node:path";

export interface WriterTranscriptCheckpoint {
	readonly path: string;
	readonly device: string;
	readonly inode: string;
	readonly bytes: number;
	readonly sha256: string;
}

/** Fixed-size raw transcript pages; base64 preserves even split UTF-8 and JSONL records. */
export const OWNED_TRANSCRIPT_PAGE_BYTES = 64 * 1024;
export interface OwnedTranscriptPage {
	revision: string;
	totalBytes: number;
	offset: number;
	nextOffset: number;
	dataBase64: string;
}

export class SessionWriterCustody {
	private readonly leaseId = randomUUID();
	private fd: number | undefined;
	private failed = false;
	private dirty = false;
	private bound = false;
	private expected: BigIntStats;
	readonly path: string;

	private constructor(path: string, fd: number, expected: BigIntStats) {
		this.path = path;
		this.fd = fd;
		this.expected = expected;
	}

	/** Acquire an existing complete regular transcript before constructing a writable manager. */
	static acquire(path: string, flockPath: string): SessionWriterCustody {
		if (process.platform !== "linux" || !isAbsolute(path) || !isAbsolute(flockPath)) {
			throw new Error("Writer custody requires Linux and explicit absolute paths");
		}
		const canonical = realpathSync(path);
		const before = lstatSync(canonical);
		if (!before.isFile() || before.nlink !== 1 || before.size === 0) {
			throw new Error("Writer custody requires an existing nonempty regular transcript without hard links");
		}
		const fd = openSync(
			canonical,
			constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0) {
				throw new Error("Writer custody requires an existing nonempty regular transcript without hard links");
			}
			// flock(2) belongs to the inherited open file description. The helper
			// exits immediately; the parent's descriptor retains the exclusive lock.
			const lock = spawnSync(flockPath, ["--exclusive", "--nonblock", "--conflict-exit-code", "73", "3"], {
				stdio: ["ignore", "ignore", "pipe", fd],
				timeout: 3000,
				env: {},
			});
			if (lock.status === 73) throw new Error("Transcript writer already owned");
			if (lock.error || lock.status !== 0) throw new Error("Transcript writer custody unavailable");
			const expected = fstatSync(fd, { bigint: true });
			const size = Number(expected.size);
			if (!Number.isSafeInteger(size)) throw new Error("Transcript size exceeds safe read range");
			const custody = new SessionWriterCustody(canonical, fd, expected);
			custody.assertHeld();
			const end = Buffer.alloc(1);
			if (size === 0 || readSync(fd, end, 0, 1, size - 1) !== 1 || end[0] !== 10) {
				throw new Error("Transcript requires repair before writer custody");
			}
			custody.assertHeld();
			return custody;
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}

	/** Reject released or replaced transcripts; never follow a replacement symlink. */
	assertHeld(): void {
		const held = this.inspectHeld();
		// Advisory flock does not exclude legacy writers. Detect observed out-of-band changes.
		if (held.size !== this.expected.size) {
			throw new Error("Transcript size changed outside writer custody");
		}
		if (held.mtimeNs !== this.expected.mtimeNs || held.ctimeNs !== this.expected.ctimeNs) {
			throw new Error("Transcript metadata changed outside writer custody");
		}
	}

	private inspectHeld(): BigIntStats {
		if (this.fd === undefined || this.failed) throw new Error("Transcript writer custody is not active");
		const held = fstatSync(this.fd, { bigint: true });
		const current = lstatSync(this.path, { bigint: true });
		if (!current.isFile() || current.nlink !== 1n || held.dev !== current.dev || held.ino !== current.ino) {
			throw new Error("Transcript identity changed while writer was held");
		}
		return held;
	}

	/** Read a bounded snapshot through the owned descriptor, without reopening or repairing its path. */
	readSnapshot<T>(read: (readChunk: (buffer: Buffer) => number) => T): T {
		this.assertHeld();
		const fd = this.fd!;
		const total = Number(this.expected.size);
		let position = 0;
		let active = true;
		try {
			const result = read((buffer) => {
				if (!active || this.fd !== fd) throw new Error("Transcript snapshot reader is no longer active");
				if (position === total) return 0;
				if (buffer.length === 0) throw new Error("Transcript snapshot requires a nonempty buffer");
				const count = readSync(fd, buffer, 0, Math.min(buffer.length, total - position), position);
				if (count === 0) throw new Error("Transcript truncated during owned read");
				position += count;
				return count;
			});
			if (position !== total) throw new Error("Transcript snapshot was not fully read");
			this.assertHeld();
			return result;
		} finally {
			active = false;
		}
	}

	/** Read a small page from this exact owned revision without materializing history. */
	readPage(offset: number, revision?: string): OwnedTranscriptPage {
		this.assertHeld();
		const totalBytes = Number(this.expected.size);
		if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes)
			throw new Error("Invalid owned transcript page offset");
		const currentRevision = `${this.leaseId}:${totalBytes}`;
		if (revision === undefined ? offset !== 0 : revision !== currentRevision)
			throw new Error("Owned transcript snapshot changed or is missing");
		const length = Math.min(OWNED_TRANSCRIPT_PAGE_BYTES, totalBytes - offset);
		const page = Buffer.allocUnsafe(length);
		let received = 0;
		while (received < length) {
			const count = readSync(this.fd!, page, received, length - received, offset + received);
			if (count === 0) throw new Error("Transcript truncated during owned page read");
			received += count;
		}
		this.assertHeld();
		return {
			revision: currentRevision,
			totalBytes,
			offset,
			nextOffset: offset + length,
			dataBase64: page.toString("base64"),
		};
	}

	/** Exact lineage for a cooperative transfer, streamed under the existing exclusive lock. */
	checkpoint(): WriterTranscriptCheckpoint {
		return this.readSnapshot((read) => {
			const hash = createHash("sha256");
			const chunk = Buffer.allocUnsafe(OWNED_TRANSCRIPT_PAGE_BYTES);
			for (let count = read(chunk); count > 0; count = read(chunk)) hash.update(chunk.subarray(0, count));
			return {
				path: this.path,
				device: String(this.expected.dev),
				inode: String(this.expected.ino),
				bytes: Number(this.expected.size),
				sha256: hash.digest("hex"),
			};
		});
	}

	/** Bind exactly one manager for the lifetime of this lease, including failed opens. */
	bindManager(): void {
		this.assertHeld();
		if (this.bound) throw new Error("Transcript writer custody already bound");
		this.bound = true;
	}

	/** Append through the locked descriptor, not a newly opened path. */
	append(line: string): void {
		this.assertHeld();
		try {
			writeFileSync(this.fd!, line);
			this.dirty = true;
			const expectedSize = this.expected.size + BigInt(Buffer.byteLength(line, "utf8"));
			const after = this.inspectHeld();
			if (after.size !== expectedSize) throw new Error("Transcript size changed outside writer custody");
			this.expected = after;
		} catch (error) {
			// A partial append is an uncertain durable effect, not permission to retry.
			this.failed = true;
			throw error;
		}
	}

	/** Flush accepted appends and release custody; repeated release is harmless. */
	release(): void {
		if (this.fd === undefined) return;
		if (this.failed) throw new Error("Transcript write outcome uncertain; custody retained");
		if (this.dirty) fdatasyncSync(this.fd);
		const fd = this.fd;
		this.fd = undefined;
		closeSync(fd);
	}
}
