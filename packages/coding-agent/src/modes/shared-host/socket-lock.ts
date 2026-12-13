/**
 * The socket owner lock `<socket path>.lock` (F10): one file, created exclusively (`wx`, 0600), holding `pid` and the process start time
 * (`/proc/<pid>/stat`, field 22). Rules, in the order they matter:
 *  - a lock that cannot be READ as a plain file of ours, or does not parse as `<pid> <starttime>`, is NOT proof of staleness: refuse and report;
 *  - a live numeric pid refuses, including a pid that was reused by another process (conservative: an unrelated live process holding the number
 *    makes the socket unavailable until that pid is gone; accepted, the start time is recorded for the report and never overrides a live pid);
 *  - a lock whose pid is gone is taken over under a TAKEOVER GUARD `<lock>.takeover` (created exclusively): only the guard holder may remove a
 *    lock. It re-reads the lock, requires the very content it judged stale, removes it and creates the new lock with `wx`, then drops the guard.
 *    Starters that find the guard wait a short bounded time and re-evaluate (they then find the winner's live lock and refuse).
 * Why a guard and not a bare `rename` of the stale lock (the RS8-A brief's smallest form): with a bare rename a late starter that judged the lock
 * stale BEFORE the winner finished can rename the winner's FRESH lock away, and putting it back races a third starter's `wx`; the double win was
 * observed (1 round in 6 of the race test). A guard closes that window.
 * Not covered: a starter that DIES while holding the guard (a few microseconds wide) leaves `<lock>.takeover`; later starters refuse and name it, an
 * operator removes it; and a process of the same user that deliberately writes locks.
 */
import { closeSync, fsyncSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { processAlive, processStartTime } from "../../core/process-identity.ts";
import { openOwnedRegular } from "../../core/trusted-directory.ts";

function readLock(lock: string): string {
	const fd = openOwnedRegular(lock, "read", "socket lock");
	try {
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

export function lockContent(pid = process.pid): string {
	return `${pid} ${processStartTime(pid) ?? "unknown"}\n`;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function createExclusive(path: string, content: string, what: string): boolean {
	try {
		const fd = openOwnedRegular(path, "create", what);
		try {
			writeSync(fd, content);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

export function claimLock(lock: string, socketPath: string): void {
	const mine = lockContent();
	const guard = `${lock}.takeover`;
	for (let attempt = 0; attempt < 60; attempt++) {
		if (createExclusive(lock, mine, "socket lock")) return;
		let text: string;
		try {
			text = readLock(lock);
		} catch (error) {
			if ((error as Error).message.endsWith("does not exist")) continue; // released between the create and the read: try again
			throw new Error(
				`Shared socket ${socketPath}: ${lock} cannot be read as a plain lock file (${(error as Error).message}); refusing, a lock that cannot be read is not proof of staleness`,
			);
		}
		const match = /^(\d+) (\S+)\n$/.exec(text);
		const pid = match ? Number(match[1]) : 0;
		if (!match || !Number.isSafeInteger(pid) || pid <= 0)
			throw new Error(
				`Shared socket ${socketPath}: ${lock} is malformed; refusing, a malformed lock is not proof of staleness`,
			);
		if (processAlive(pid))
			throw new Error(
				`Shared socket ${socketPath} is in use: ${lock} is held by pid ${pid} (start ${match[2]}; a live pid is never overridden, even a reused one)`,
			);
		// stale: only the holder of the takeover guard may remove it
		if (!createExclusive(guard, mine, "socket lock takeover guard")) {
			sleep(25);
			continue; // someone is taking over: re-evaluate (their new lock is live, or the guard is gone)
		}
		try {
			let again: string | undefined;
			try {
				again = readLock(lock);
			} catch {
				again = undefined; // gone: nothing to remove
			}
			if (again === undefined || again === text) {
				if (again !== undefined) unlinkSync(lock);
				if (createExclusive(lock, mine, "socket lock")) return;
			}
		} finally {
			try {
				unlinkSync(guard);
			} catch {
				// already gone
			}
		}
	}
	throw new Error(
		`Shared socket ${socketPath}: could not take ${lock} (a takeover guard ${guard} stays; if no starter is running, remove it); refusing`,
	);
}

export function releaseLock(lock: string, mine = lockContent()): void {
	try {
		if (readLock(lock) === mine) unlinkSync(lock);
	} catch {
		// Already gone, replaced, or not ours to read.
	}
}
