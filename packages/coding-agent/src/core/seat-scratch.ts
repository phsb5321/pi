/**
 * Per-seat scratch roots for the shared host.
 *
 * A shared host runs many seats in one process. Pointing `process.env.TMPDIR` at one seat's directory (what a per-session
 * scratch runtime does) leaks it to every other seat and to the host's own children. Here the HOST gives each seat a private
 * root and puts it into that seat's env only (`ctx.env` and the env of every tool the seat spawns); the host's own env is
 * never written.
 *
 * What this is: distinct roots and scoped cleanup. What it is not: a security boundary. Mode 0700 keeps other OS users out;
 * two seats of the SAME OS user can still open each other's roots, so nothing here isolates seat tools from each other.
 */

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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

/** Creates one seat's root: exclusive (a name that exists is an error), mode 0700, then validated again with lstat. */
export function createSeatScratch(parent: string, clientId: string): string {
	assertPrivateDirectory(parent, "seat scratch parent");
	const label = clientId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
	const root = join(parent, `seat-${label}-${randomBytes(8).toString("hex")}`);
	mkdirSync(root, { mode: 0o700 }); // non-recursive: EEXIST refuses an existing path
	assertPrivateDirectory(root, "seat scratch root");
	return root;
}

/**
 * Removes ONE seat root. Refuses anything that is not a direct child of `parent` named like a seat root, and re-validates
 * the directory first, so a swapped symlink or a foreign directory is left alone. Never throws for a missing root.
 */
export function removeSeatScratch(parent: string, root: string): void {
	if (dirname(root) !== parent || !basename(root).startsWith("seat-")) {
		throw new Error(`refusing to remove ${root}: not a seat root under ${parent}`);
	}
	try {
		lstatSync(root);
	} catch {
		return;
	}
	assertPrivateDirectory(root, "seat scratch root");
	rmSync(root, { recursive: true, force: true });
}
