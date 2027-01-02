/** Durable, lock-guarded rollback ledger at <cwd>/.pi/harness/ledger.json. */

import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ApplyResult, LedgerEntry, LedgerFile, LedgerFileSnapshot } from "./types.ts";
import { HARNESS_COMPONENTS } from "./types.ts";

export const MAX_LEDGER_ENTRIES = 500;
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_BUDGET_MS = 3_000;

let tempCounter = 0;

function ledgerDir(cwd: string): string {
	return join(resolve(cwd), ".pi", "harness");
}

export function getLedgerPath(cwd: string): string {
	return join(ledgerDir(cwd), "ledger.json");
}

/** Atomic temp-write + rename preserving existing file mode. */
export function writeFileAtomic(absPath: string, content: string): void {
	mkdirSync(dirname(absPath), { recursive: true });
	const mode = existsSync(absPath) ? statSync(absPath).mode & 0o777 : 0o644;
	const tmpPath = join(dirname(absPath), `.${basename(absPath)}.${process.pid}.${++tempCounter}.tmp`);
	try {
		writeFileSync(tmpPath, content, { encoding: "utf-8", mode });
		renameSync(tmpPath, absPath);
	} catch (err) {
		rmSync(tmpPath, { force: true });
		throw err;
	}
}

function capEntries(entries: LedgerEntry[]): LedgerEntry[] {
	if (entries.length <= MAX_LEDGER_ENTRIES) return entries;
	const kept = [...entries];
	let excess = kept.length - MAX_LEDGER_ENTRIES;
	for (let i = 0; i < kept.length && excess > 0; ) {
		if (kept[i]!.status === "REVERTED") {
			kept.splice(i, 1);
			excess--;
		} else {
			i++;
		}
	}
	return kept.length > MAX_LEDGER_ENTRIES ? kept.slice(kept.length - MAX_LEDGER_ENTRIES) : kept;
}

function writeLedgerUnlocked(cwd: string, entries: LedgerEntry[]): void {
	const payload: LedgerFile = { version: 1, entries: capEntries(entries) };
	writeFileAtomic(getLedgerPath(cwd), `${JSON.stringify(payload, null, 2)}\n`);
}

function isValidSnapshot(value: unknown): value is LedgerFileSnapshot {
	if (!value || typeof value !== "object") return false;
	const o = value as Record<string, unknown>;
	return (
		typeof o.relPath === "string" &&
		typeof o.existed === "boolean" &&
		(o.content === undefined || typeof o.content === "string")
	);
}

function isValidEntry(value: unknown): value is LedgerEntry {
	if (!value || typeof value !== "object") return false;
	const o = value as Record<string, unknown>;
	return (
		typeof o.id === "string" &&
		typeof o.timestamp === "number" &&
		typeof o.component === "string" &&
		(HARNESS_COMPONENTS as readonly string[]).includes(o.component) &&
		typeof o.targetRel === "string" &&
		typeof o.summary === "string" &&
		(o.action === "CREATE" || o.action === "UPDATE") &&
		(o.status === "APPLIED" || o.status === "REVERTED") &&
		typeof o.appliedContent === "string" &&
		Array.isArray(o.previousFiles) &&
		o.previousFiles.every(isValidSnapshot)
	);
}

/** Read the ledger from disk; never throws and backs up corrupt JSON instead of crashing. */
export function readLedger(cwd: string): LedgerFile {
	const file = getLedgerPath(cwd);
	if (!existsSync(file)) return { version: 1, entries: [] };
	try {
		const raw = readFileSync(file, "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).version === 1) {
			const list = (parsed as Record<string, unknown>).entries;
			if (Array.isArray(list)) {
				return { version: 1, entries: list.filter(isValidEntry) };
			}
		}
		throw new Error("Invalid ledger shape");
	} catch {
		try {
			mkdirSync(ledgerDir(cwd), { recursive: true });
			renameSync(file, join(ledgerDir(cwd), `ledger.corrupt-${Date.now()}-${++tempCounter}.json`));
		} catch {
			// best-effort backup
		}
		return { version: 1, entries: [] };
	}
}

/** Append an entry while the caller already holds the cwd ledger lock. */
export function appendLedgerEntryUnlocked(cwd: string, entry: LedgerEntry): void {
	const entries = readLedger(cwd).entries.filter((e) => e.id !== entry.id);
	entries.push(entry);
	writeLedgerUnlocked(cwd, entries);
}

/** Cross-process lock file with 30s stale-lock cleanup for a synchronous critical section. */
function withFileLock<T>(cwd: string, fn: () => T): T {
	const dir = ledgerDir(cwd);
	mkdirSync(dir, { recursive: true });
	const lockPath = join(dir, "ledger.lock");
	const deadline = Date.now() + LOCK_WAIT_BUDGET_MS;
	let fd: number | undefined;
	for (;;) {
		try {
			fd = openSync(lockPath, "wx");
			writeFileSync(fd, `${process.pid}\n`);
			break;
		} catch (err) {
			const code = (err as { code?: string }).code;
			if (code === "ENOENT") {
				mkdirSync(dir, { recursive: true });
				continue;
			}
			if (code !== "EEXIST") throw err;
			try {
				if (Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS) {
					rmSync(lockPath, { force: true });
					continue;
				}
			} catch {
				continue; // lock released between open and stat
			}
			if (Date.now() > deadline) break; // degrade to unlocked rather than deadlock session
			const until = Date.now() + 15;
			while (Date.now() < until) {
				// short synchronous backoff for cross-process contention
			}
		}
	}
	try {
		return fn();
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
			rmSync(lockPath, { force: true });
		}
	}
}

/** Serialize read-modify-write mutations per cwd across processes via ledger.lock. */
export function withLedgerLock<T>(cwd: string, fn: () => T): T {
	const key = resolve(cwd);
	mkdirSync(key, { recursive: true });
	return withFileLock(key, fn);
}

/** Append an entry to the durable ledger atomically under the ledger lock. */
export function appendLedgerEntry(cwd: string, entry: LedgerEntry): void {
	withLedgerLock(cwd, () => {
		const entries = readLedger(cwd).entries.filter((e) => e.id !== entry.id);
		entries.push(entry);
		writeLedgerUnlocked(cwd, entries);
	});
}

export function listLedgerEntries(cwd: string): LedgerEntry[] {
	return readLedger(cwd).entries;
}

/** Restore every file snapshot in reverse order: delete created files, rewrite prior bytes otherwise. */
export function restoreSnapshots(cwd: string, snapshots: readonly LedgerFileSnapshot[]): void {
	const root = resolve(cwd);
	for (const snap of [...snapshots].reverse()) {
		const abs = resolve(root, snap.relPath);
		if (!abs.startsWith(root + sep)) continue;
		if (!snap.existed) {
			rmSync(abs, { force: true });
			try {
				rmdirSync(dirname(abs));
			} catch {
				// directory non-empty or already gone
			}
		} else if (snap.content !== undefined) {
			writeFileAtomic(abs, snap.content);
		}
	}
}

/** Roll back a specific ledger entry (or the most recent APPLIED entry) and persist REVERTED status. */
export function rollbackLast(cwd: string, id?: string): ApplyResult {
	return withLedgerLock(cwd, () => {
		const ledger = readLedger(cwd);
		const entry = id
			? ledger.entries.find((e) => e.id === id)
			: [...ledger.entries].reverse().find((e) => e.status === "APPLIED");
		if (!entry) {
			return {
				success: false,
				error: id ? `Ledger entry ${id} not found.` : "No applied ledger entries to roll back.",
			};
		}
		if (entry.status === "REVERTED") {
			return { success: false, error: `Ledger entry ${entry.id} is already reverted.` };
		}
		try {
			restoreSnapshots(cwd, entry.previousFiles);
			entry.status = "REVERTED";
			entry.revertedAt = Date.now();
			writeLedgerUnlocked(cwd, ledger.entries);
			return { success: true, ledgerEntry: { ...entry }, previousFiles: entry.previousFiles };
		} catch (err) {
			return { success: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
}
