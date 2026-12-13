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
import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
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

// /proc links are canonical paths, so the root is compared as given AND as resolved (the scratch parent may sit behind a symlink or a bind mount).
const underRoot = (target: string, roots: readonly string[]): boolean => {
	const path = target.endsWith(" (deleted)") ? target.slice(0, -" (deleted)".length) : target;
	return roots.some((root) => path === root || path.startsWith(`${root}/`));
};

/**
 * Looks for a process of this user that still uses `root`: its cwd or any open file under it. A bounded, targeted scan (cwd and
 * fd links only: no environ, no cgroup, no status; at most `limit` processes). Returns a description of the first holder, or of why
 * the scan cannot say ("cannot inspect", "too many processes"), or undefined when nothing holds the root. Not atomic: a process
 * can start using the root after the scan, so this narrows the window, it does not close it.
 */
export function findScratchHolder(root: string, options: { limit?: number; self?: number } = {}): string | undefined {
	const uid = effectiveUid();
	if (uid === undefined) return "no POSIX uid: cannot scan";
	const roots = [root, realpathSync(root)];
	const limit = options.limit ?? 10_000;
	const self = options.self ?? process.pid;
	let seen = 0;
	for (const name of readdirSync("/proc")) {
		if (!/^[0-9]+$/.test(name) || Number(name) === self) continue;
		if (++seen > limit) return `more than ${limit} processes: cannot scan`;
		const base = `/proc/${name}`;
		try {
			if (statSync(base).uid !== uid) continue;
			if (underRoot(readlinkSync(`${base}/cwd`), roots)) return `pid ${name} has its cwd in the root`;
			for (const fd of readdirSync(`${base}/fd`)) {
				if (underRoot(readlinkSync(`${base}/fd/${fd}`), roots)) return `pid ${name} holds fd ${fd} in the root`;
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ESRCH") continue; // the process or the fd went away
			return `cannot inspect pid ${name}: ${code ?? (error as Error).message}`;
		}
	}
	return undefined;
}

export type SeatScratchRelease = { readonly removed: true } | { readonly removed: false; readonly reason: string };

/**
 * Removes ONE seat root, only when it is still the directory that was created (dev+inode), it is a plain directory owned by us
 * with mode 0700, and no process of this user holds it. Otherwise the root is LEFT and the reason returned. A root that is already
 * gone counts as removed. Never removes anything that is not a direct child of `parent` named like a seat root.
 */
export function removeSeatScratch(parent: string, scratch: SeatScratch): SeatScratchRelease {
	const { root } = scratch;
	if (dirname(root) !== parent || !basename(root).startsWith("seat-")) {
		throw new Error(`refusing to remove ${root}: not a seat root under ${parent}`);
	}
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(root);
	} catch {
		return { removed: true };
	}
	if (stat.dev !== scratch.dev || stat.ino !== scratch.ino)
		return { removed: false, reason: "the root is not the directory that was created (identity changed)" };
	assertPrivateDirectory(root, "seat scratch root");
	const holder = findScratchHolder(root);
	if (holder) return { removed: false, reason: holder };
	rmSync(root, { recursive: true, force: true });
	return { removed: true };
}
