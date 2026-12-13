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

const SCAN_DEFAULTS = { maxProcesses: 10_000, maxFdsPerProcess: 20_000, maxMs: 5_000 } as const;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const vanished = (error: unknown) => {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ESRCH";
};

export interface HolderScanOptions {
	/** Processes looked at before the scan gives up. */
	maxProcesses?: number;
	/** Open files looked at per process before the scan gives up. */
	maxFdsPerProcess?: number;
	/** Wall time before the scan gives up. */
	maxMs?: number;
	/** The pid to skip (default: this process). */
	self?: number;
	/** Test seam: the three reads of the scan, so a vanishing or unreadable file can be staged. Default: the real /proc. */
	ops?: Partial<ProcOps>;
}

interface ProcOps {
	readdir: (path: string) => string[];
	readlink: (path: string) => string;
	uidOf: (path: string) => number;
}

/**
 * Looks for a process of this user that still uses `root`: its cwd or any open file under it. Targeted (cwd and fd links only: no
 * environ, no cgroup, no status) and bounded in processes, files per process and wall time; it yields to the event loop between
 * processes (and every 512 files), because a shared host serves every seat on that loop.
 *
 * Fails CLOSED. It returns a description of a holder, or of why it cannot say (a cap was hit, a link could not be read), and
 * undefined only when every process and every file was looked at and none is under the root. A process or file that vanished
 * mid-scan (ENOENT/ESRCH) is skipped alone: the rest of that process's files are still looked at. A holder found anywhere wins over
 * an unreadable one. Not atomic: a process can start using the root after the scan; callers re-check the root's identity after it.
 */
export async function findScratchHolder(root: string, options: HolderScanOptions = {}): Promise<string | undefined> {
	const uid = effectiveUid();
	if (uid === undefined) return "no POSIX uid: cannot scan";
	const roots = [root, realpathSync(root)];
	const maxProcesses = options.maxProcesses ?? SCAN_DEFAULTS.maxProcesses;
	const maxFds = options.maxFdsPerProcess ?? SCAN_DEFAULTS.maxFdsPerProcess;
	const maxMs = options.maxMs ?? SCAN_DEFAULTS.maxMs;
	const self = options.self ?? process.pid;
	const ops: ProcOps = {
		readdir: readdirSync,
		readlink: readlinkSync,
		uidOf: (path) => statSync(path).uid,
		...options.ops,
	};
	const started = Date.now();
	const overTime = () => Date.now() - started >= maxMs;
	let unreadable: string | undefined;
	let seen = 0;
	for (const name of ops.readdir("/proc")) {
		if (!/^[0-9]+$/.test(name) || Number(name) === self) continue;
		if (++seen > maxProcesses) return `more than ${maxProcesses} processes: cannot scan`;
		if (overTime()) return `scan took longer than ${maxMs} ms: cannot scan`;
		await yieldToEventLoop();
		const base = `/proc/${name}`;
		try {
			if (ops.uidOf(base) !== uid) continue;
		} catch (error) {
			if (vanished(error)) continue;
			unreadable ??= `cannot inspect pid ${name}: ${(error as Error).message}`;
			continue;
		}
		// Each link on its own: one that vanished or cannot be read must not hide the others.
		const held = (link: string, what: string): string | undefined => {
			try {
				if (underRoot(ops.readlink(link), roots)) return `pid ${name} ${what} in the root`;
			} catch (error) {
				if (!vanished(error))
					unreadable ??= `cannot inspect pid ${name} (${what}): ${(error as NodeJS.ErrnoException).code}`;
			}
			return undefined;
		};
		const cwd = held(`${base}/cwd`, "has its cwd");
		if (cwd) return cwd;
		let fds: string[] = [];
		try {
			fds = ops.readdir(`${base}/fd`);
		} catch (error) {
			if (!vanished(error))
				unreadable ??= `cannot inspect pid ${name}: fd list ${(error as NodeJS.ErrnoException).code}`;
		}
		if (fds.length > maxFds) return `pid ${name} has more than ${maxFds} open files: cannot scan`;
		let looked = 0;
		for (const fd of fds) {
			const hit = held(`${base}/fd/${fd}`, `holds fd ${fd}`);
			if (hit) return hit;
			if (++looked % 512 === 0) {
				if (overTime()) return `scan took longer than ${maxMs} ms: cannot scan`;
				await yieldToEventLoop();
			}
		}
	}
	return unreadable;
}

export type SeatScratchRelease = { readonly removed: true } | { readonly removed: false; readonly reason: string };

const IDENTITY_CHANGED = "the root is not the directory that was created (identity changed)";

/**
 * Removes ONE seat root, only when it is still the directory that was created (dev+inode), it is a plain directory owned by us
 * with mode 0700, and no process of this user holds it. The identity is checked before the scan AND again after it, immediately
 * before the removal (the scan yields to the event loop, so the directory can be swapped meanwhile). Otherwise the root is LEFT and the
 * reason returned. A root that is already gone counts as removed. Never removes anything that is not a direct child of `parent` named
 * like a seat root. `scan` is for tests.
 */
export async function removeSeatScratch(
	parent: string,
	scratch: SeatScratch,
	scan: (root: string) => Promise<string | undefined> = findScratchHolder,
): Promise<SeatScratchRelease> {
	const { root } = scratch;
	if (dirname(root) !== parent || !basename(root).startsWith("seat-")) {
		throw new Error(`refusing to remove ${root}: not a seat root under ${parent}`);
	}
	const sameDirectory = (): "gone" | "same" | "changed" => {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(root);
		} catch {
			return "gone";
		}
		return stat.dev === scratch.dev && stat.ino === scratch.ino ? "same" : "changed";
	};
	const before = sameDirectory();
	if (before === "gone") return { removed: true };
	if (before === "changed") return { removed: false, reason: IDENTITY_CHANGED };
	assertPrivateDirectory(root, "seat scratch root");
	const holder = await scan(root);
	if (holder) return { removed: false, reason: holder };
	const after = sameDirectory();
	if (after === "gone") return { removed: true };
	if (after === "changed") return { removed: false, reason: `${IDENTITY_CHANGED} during the holder scan` };
	rmSync(root, { recursive: true, force: true });
	return { removed: true };
}
