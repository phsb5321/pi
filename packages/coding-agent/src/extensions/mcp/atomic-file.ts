/**
 * Cross-process safe replacement of a small JSON file that every session of a host (and other hosts of the same user) reads.
 *
 * A temp file plus rename gives readers the old or the new file, never half of one. It is not a transaction: two writers that
 * each read, edit and rename can erase each other's change, so read-modify-write goes through `withFileLock`, which holds an
 * exclusive lock file next to the target for the whole read-edit-write. The lock is advisory (every writer in this package takes
 * it; an editor that does not still races) and bounded: a writer waits `waitMs`, then fails; a lock whose owner process is gone,
 * or that is older than `staleMs`, is taken over.
 *
 * `writeFileAtomic` keeps the target's mode and, when the file belongs to this user, its owner. A temp file created by a
 * different user (root editing a user's file) cannot be given back to that user without privileges: the write is refused rather
 * than silently changing the owner. ACLs and extended attributes are not copied.
 */
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number) => Atomics.wait(sleepBuffer, 0, 0, ms);

function ownerAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface FileLockOptions {
	/** Longest a writer waits for the lock. Default 5 s. */
	waitMs?: number;
	/** A lock older than this is taken over even if its owner pid looks alive (pid reuse). Default 30 s. */
	staleMs?: number;
}

/** Runs `action` while holding `<path>.lock` (created exclusively). Throws when the lock cannot be taken within `waitMs`. */
export function withFileLock<T>(path: string, action: () => T, options: FileLockOptions = {}): T {
	const lock = `${path}.lock`;
	const waitMs = options.waitMs ?? 5000;
	const staleMs = options.staleMs ?? 30_000;
	const deadline = Date.now() + waitMs;
	let token: string | undefined;
	for (;;) {
		try {
			const fd = openSync(lock, "wx", 0o600);
			token = `${process.pid}:${randomBytes(8).toString("hex")}`;
			try {
				writeSync(fd, token);
			} finally {
				closeSync(fd);
			}
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		try {
			const age = Date.now() - statSync(lock).mtimeMs;
			const owner = Number.parseInt(readFileSync(lock, "utf8"), 10);
			if (age > staleMs || (Number.isInteger(owner) && !ownerAlive(owner))) {
				// Take over: move the dead lock aside first so two takers cannot both delete a fresh one.
				const aside = `${lock}.${randomBytes(4).toString("hex")}.stale`;
				renameSync(lock, aside);
				rmSync(aside, { force: true });
				continue;
			}
		} catch {
			continue; // released between the checks: try again
		}
		if (Date.now() >= deadline) throw new Error(`${path}: another writer holds ${lock} (waited ${waitMs} ms)`);
		sleep(10);
	}
	try {
		return action();
	} finally {
		try {
			// Only our own lock: a taken-over lock belongs to its new owner.
			if (readFileSync(lock, "utf8") === token) unlinkSync(lock);
		} catch {
			// already gone
		}
	}
}

/**
 * Replaces `path` (or the file a symlink at `path` points to) with `text`: a temp file in the same directory, created
 * exclusively (`wx`) with the target's mode (set with fchmod, so the umask cannot narrow it), the target's owner when it differs
 * from ours and can be kept, fsync'd, renamed over the target; the directory is fsync'd best effort. The temp is removed on
 * any failure.
 */
export function writeFileAtomic(path: string, text: string, tempSuffix = ".tmp"): void {
	const target = existsSync(path) ? realpathSync(path) : path;
	const existing = existsSync(target) ? statSync(target) : undefined;
	const temp = `${target}.${randomBytes(6).toString("hex")}${tempSuffix}`;
	let fd: number | undefined;
	try {
		const mode = existing ? existing.mode & 0o777 : 0o600;
		fd = openSync(temp, "wx", mode);
		fchmodSync(fd, mode); // the umask must not narrow it
		if (existing) {
			const now = fstatSync(fd);
			if (now.uid !== existing.uid || now.gid !== existing.gid) fchownSync(fd, existing.uid, existing.gid);
		}
		writeSync(fd, text);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, target);
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		rmSync(temp, { force: true });
		throw error;
	}
	try {
		const dir = openSync(dirname(target), "r");
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
	} catch {
		// Directory fsync is best effort (not every filesystem allows it).
	}
}
