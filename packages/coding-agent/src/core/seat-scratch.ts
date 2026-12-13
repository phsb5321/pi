/**
 * Per-seat scratch roots for the shared host.
 *
 * A shared host runs many seats in one process. Pointing `process.env.TMPDIR` at one seat's directory (what a per-session
 * scratch runtime does) leaks it to every other seat and to the host's own children. Here the HOST gives each seat a private
 * root and puts it into that seat's env only (`ctx.env` and the env of every tool the seat spawns); the host's own env is
 * never written.
 *
 * What this is: distinct roots. What it is not: cleanup, and not a security boundary. The host NEVER removes a seat's root: not on
 * release, not on close (RS7-A: in-process recursive removal needs a holder scan whose every bound is another way to be wrong, so
 * it was deleted). A root is created and recorded in `ledger.jsonl` ("created"), and marked "released" there when its seat is
 * released; what is left is left for an outside reaper (see RS7-A/RESULT.md: the existing `pi-scratch-reaper` does NOT cover it).
 * Mode 0700 keeps other OS users out; two seats of the SAME OS user can still open each other's roots.
 */

import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, opendirSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { processStartTime } from "./process-identity.ts";
import { openOwnedRegular } from "./trusted-directory.ts";

/** The env keys a seat's scratch root is published under. */
export const SEAT_SCRATCH_ENV_KEYS = ["TMPDIR", "PI_SCRATCH_DIR", "PI_ARTIFACT_ROOT"] as const;

function effectiveUid(): number | undefined {
	return typeof process.geteuid === "function" ? process.geteuid() : undefined;
}

/** Throws unless `path` is a real directory (not a symlink), owned by this user, mode exactly 0700. */
function assertPrivateDirectory(path: string, what: string): void {
	const uid = effectiveUid();
	if (uid === undefined) throw new Error(`${what}: per-seat scratch needs a POSIX host`);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
	} catch (error) {
		throw new Error(`${what} ${path} is not readable: ${(error as Error).message}`);
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${what} ${path} is not a plain directory`);
	if (stat.uid !== uid) throw new Error(`${what} ${path} is not owned by the host user`);
	if ((stat.mode & 0o777) !== 0o700) throw new Error(`${what} ${path} is not mode 0700`);
}

/**
 * Creates (or re-validates) a host-owned private directory: the parent of all seat roots, or the transpile cache. `parent` must be absolute and must live under a directory
 * the host itself owns (the shared host passes a child of its 0700 socket directory); it is created 0700 if missing.
 */
export function ensurePrivateDirectory(parent: string): string {
	const absolute = resolve(parent);
	if (absolute !== parent) throw new Error(`private directory ${parent} must be an absolute, normalized path`);
	try {
		lstatSync(absolute);
	} catch {
		mkdirSync(absolute, { mode: 0o700 });
	}
	assertPrivateDirectory(absolute, "private directory");
	return absolute;
}

/** A created seat root and the identity it was created with: removal re-checks both, so a swapped directory is never removed. */
export interface SeatScratch {
	readonly root: string;
	readonly dev: number;
	readonly ino: number;
}

/** Creates one seat's root: exclusive (a name that exists is an error), mode 0700, validated with lstat; its dev+inode are recorded. */
export function createSeatScratch(parent: string, clientId: string): SeatScratch {
	assertPrivateDirectory(parent, "seat scratch parent");
	const label = clientId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
	const root = join(parent, `seat-${label}-${randomBytes(8).toString("hex")}`);
	mkdirSync(root, { mode: 0o700 }); // non-recursive: EEXIST refuses an existing path
	assertPrivateDirectory(root, "seat scratch root");
	const stat = lstatSync(root);
	return { root, dev: stat.dev, ino: stat.ino };
}

const LEDGER = "ledger.jsonl";

/**
 * Appends one JSON line to `<parent>/ledger.jsonl` (opened `O_NOFOLLOW`, created 0600; it must be a regular file of ours with one link).
 * Best-effort local diagnostics: a short append can leave a torn record, and the ledger is not fsynced or used to authorize deletion.
 */
export function recordSeatScratch(parent: string, scratch: SeatScratch, state: "created" | "released"): void {
	const fd = openOwnedRegular(join(parent, LEDGER), "append", "scratch ledger");
	try {
		writeSync(
			fd,
			`${JSON.stringify({ state, root: scratch.root, dev: scratch.dev, ino: scratch.ino, at: new Date().toISOString() })}\n`,
		);
	} finally {
		closeSync(fd);
	}
}

/** The name of the ownership record inside every root. */
export const SEAT_OWNER_FILE = ".pi-seat-owner.json";

export interface SeatOwnerRecord {
	version: 1;
	kind: "pi-shared-host-seat";
	hostPid: number;
	hostStartTime: string | null;
	clientId: string;
	root: string;
	createdAtMs: number;
}

/**
 * The ownership record of a root (host pid + process start time + created-at, 0600, exclusive create). It is "in the spirit of" the pi-hooks
 * reaper's `.pi-artifact-owner.json` and differs from it on purpose, so the existing reaper never mistakes these roots for its own: other file
 * name; no `sessionHash`, `token` or `cgroupHash`; the root name is `seat-<id>-<hex>`, not the reaper's `<sessionHash>-<pid>-<nonce>`; it records the
 * HOST pid (all seats of one host share it), the host's start time (so a reused pid is told from the host), and the seat id.
 */
function writeOwnerRecord(scratch: SeatScratch, clientId: string): void {
	const record: SeatOwnerRecord = {
		version: 1,
		kind: "pi-shared-host-seat",
		hostPid: process.pid,
		hostStartTime: processStartTime(process.pid) ?? null,
		clientId,
		root: scratch.root,
		createdAtMs: Date.now(),
	};
	const fd = openOwnedRegular(join(scratch.root, SEAT_OWNER_FILE), "create", "seat owner record");
	try {
		writeSync(fd, `${JSON.stringify(record)}\n`);
	} finally {
		closeSync(fd);
	}
}

/** How many `seat-*` entries the parent holds, counting at most `limit + 1` (a bounded walk of one directory). */
export function countRetainedRoots(parent: string, limit: number): number {
	const dir = opendirSync(parent);
	let count = 0;
	try {
		for (let entry = dir.readSync(); entry && count <= limit; entry = dir.readSync())
			if (entry.name.startsWith("seat-")) count++;
	} finally {
		dir.closeSync();
	}
	return count;
}

/**
 * Creates one seat's root, writes its ownership record and records it in the ledger. A root that cannot be recorded is not kept: the owner record (if
 * written) and the then-empty directory are removed with a single-file unlink and a NON-recursive rmdir (nothing else can be in it yet), and the error
 * is thrown.
 */
export function createRecordedSeatScratch(parent: string, clientId: string): SeatScratch {
	const scratch = createSeatScratch(parent, clientId);
	try {
		writeOwnerRecord(scratch, clientId);
		recordSeatScratch(parent, scratch, "created");
	} catch (error) {
		try {
			unlinkSync(join(scratch.root, SEAT_OWNER_FILE));
		} catch {
			// not written
		}
		rmdirSync(scratch.root);
		throw error;
	}
	return scratch;
}
