/** Read-only paged census. Resume with --cursor; a page boundary is not a retention or coverage cap. */
import { closeSync, fstatSync, lstatSync, readSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "../../core/process-identity.ts";
import { SEAT_OWNER_FILE, type SeatOwnerRecord } from "../../core/seat-scratch.ts";
import { assertTrustedDirectory, defaultStateHome, openOwnedRegular } from "../../core/trusted-directory.ts";
import {
	decodeCursor,
	directoryStamp,
	inode,
	type LedgerState,
	openDirectoryAt,
	type ReportCursor,
	ROOTS_PER_BATCH,
	walkPage,
} from "./scratch-report-cursor.ts";

export interface ScratchRootReport {
	name: string;
	ledger: LedgerState | "unrecorded" | "unknown";
	ownerStatus: "live" | "dead" | "no-record" | "unknown";
	hostPid: number | null;
	clientId: string | null;
	createdAtMs: number | null;
	entries: number;
	bytes: number;
	truncated: boolean;
}

export interface ScratchReport {
	parent: string;
	roots: ScratchRootReport[];
	/** Totals cover completed roots on this page only. */
	totals: {
		roots: number;
		bytes: number;
		released: number;
		liveOwner: number;
		noRecord: number;
		unknownOwner: number;
	};
	ledger: { lines: number; malformed: number; truncated: boolean; unreadable: boolean };
	rootsTruncated: boolean;
	complete: boolean;
	nextCursor?: string;
}

interface ReportOptions {
	cursor?: string;
	entriesPerPage?: number;
	ledgerBytesPerPage?: number;
}

function readSmall(path: string, limit: number): { text: string; truncated: boolean } | undefined {
	let fd: number | undefined;
	try {
		fd = openOwnedRegular(path, "read", "scratch file");
		const buffer = Buffer.alloc(limit + 1);
		let size = 0;
		while (size < buffer.length) {
			const n = readSync(fd, buffer, size, buffer.length - size, null);
			if (n === 0) break;
			size += n;
		}
		return { text: buffer.toString("utf8", 0, Math.min(size, limit)), truncated: size > limit };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function openLedger(parent: string): number | undefined {
	const path = join(parent, "ledger.jsonl");
	try {
		lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return openOwnedRegular(path, "read", "scratch ledger");
}

function initialCursor(parent: string, parentStamp: string): ReportCursor {
	const cursor: ReportCursor = {
		version: 1,
		parent,
		parentStamp,
		parentOffset: 0,
		parentDone: false,
		coverageIncomplete: false,
		ledgerFile: null,
		ledger: { lines: 0, malformed: 0, truncated: false },
		ledgerUnreadable: false,
		batch: [],
		states: [],
		ledgerOffset: 0,
		rootIndex: 0,
		walk: null,
	};
	let fd: number | undefined;
	try {
		fd = openLedger(parent);
		if (fd !== undefined) {
			const stat = fstatSync(fd, { bigint: true });
			if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ledger offset is not representable");
			cursor.ledgerFile = { size: Number(stat.size), stamp: inode(stat) };
			cursor.ledger.truncated = stat.size > 0n;
		}
	} catch {
		cursor.ledgerUnreadable = true;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	return cursor;
}

/**
 * Scan the append-only prefix captured at the start, one complete record at a time. A page ends on a newline or at the frozen EOF.
 * ponytail: replay that prefix for each batch to bound cursor state without a database or a report-owned file. The readSync buffer stays
 * fixed; only an individual JSONL record, not the entire ledger, is assembled for parsing. Appends after the frozen EOF belong to a new report.
 */
function ledgerPage(state: ReportCursor, budget: number): void {
	const file = state.ledgerFile;
	if (!file || state.ledgerUnreadable || state.ledgerOffset === file.size) return;
	const count = state.ledger.truncated;
	const wanted = new Map(state.batch.map((name, i) => [join(state.parent, name), i]));
	const row = (data: Buffer) => {
		if (data.length === 0) return;
		if (count) state.ledger.lines++;
		try {
			const value = JSON.parse(data.toString("utf8")) as { root?: unknown; state?: unknown } | null;
			if (typeof value?.root !== "string" || (value.state !== "created" && value.state !== "released"))
				throw new Error("invalid ledger row");
			const i = wanted.get(value.root);
			if (i !== undefined) state.states[i] = value.state;
		} catch {
			if (count) state.ledger.malformed++;
		}
	};
	let fd: number | undefined;
	try {
		fd = openLedger(state.parent);
		const stat = fd === undefined ? undefined : fstatSync(fd, { bigint: true });
		if (fd === undefined || !stat || inode(stat) !== file.stamp || stat.size < BigInt(file.size))
			throw new Error("ledger changed");
		const buffer = Buffer.alloc(64 * 1024);
		const begin = state.ledgerOffset;
		let position = begin;
		let fragments: Buffer[] = [];
		while (position < file.size) {
			const n = readSync(fd, buffer, 0, Math.min(buffer.length, file.size - position), position);
			if (n === 0) throw new Error("ledger shortened during scan");
			const chunk = buffer.subarray(0, n);
			let at = 0;
			for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, at)) {
				const last = chunk.subarray(at, nl);
				row(fragments.length ? Buffer.concat([...fragments, last]) : last);
				fragments = [];
				at = nl + 1;
				state.ledgerOffset = position + at;
				if (state.ledgerOffset - begin >= budget && state.ledgerOffset < file.size) return;
			}
			if (at < n) fragments.push(Buffer.from(chunk.subarray(at)));
			position += n;
		}
		if (fragments.length) row(Buffer.concat(fragments));
		state.ledgerOffset = file.size;
		state.ledger.truncated = false;
	} catch {
		state.ledgerUnreadable = true;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function nextBatch(state: ReportCursor, budget: number): void {
	const dir = openDirectoryAt(state.parent, state.parentStamp, state.parentOffset);
	try {
		for (let n = 0; n < budget && state.batch.length < ROOTS_PER_BATCH; n++) {
			const entry = dir.readSync();
			if (!entry) {
				state.parentDone = true;
				break;
			}
			state.parentOffset++;
			if (!entry.name.startsWith("seat-")) continue;
			if (!entry.isDirectory()) {
				state.coverageIncomplete = true;
				continue;
			}
			state.batch.push(entry.name);
		}
	} finally {
		dir.closeSync();
	}
	if (directoryStamp(state.parent) !== state.parentStamp)
		throw new Error("scratch report parent changed; start a new observation");
	state.states = state.batch.map(() => null);
}

function ownerStatus(pid: number, start: string | null): ScratchRootReport["ownerStatus"] {
	if (typeof start !== "string" || !/^\d+$/.test(start)) return "unknown";
	try {
		process.kill(pid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return "dead";
		if (code !== "EPERM") return "unknown";
	}
	return processStartTime(pid) === start ? "live" : "unknown";
}

function reportRoot(
	root: string,
	name: string,
	ledger: ScratchRootReport["ledger"],
	entries: number,
	bytes: number,
	truncated: boolean,
): ScratchRootReport {
	const raw = readSmall(join(root, SEAT_OWNER_FILE), 4096);
	let owner: SeatOwnerRecord | undefined;
	try {
		owner = raw && !raw.truncated ? (JSON.parse(raw.text) as SeatOwnerRecord) : undefined;
	} catch {
		owner = undefined;
	}
	const confirmed =
		owner?.version === 1 &&
		owner.kind === "pi-shared-host-seat" &&
		owner.root === root &&
		Number.isSafeInteger(owner.hostPid) &&
		owner.hostPid > 0
			? owner
			: undefined;
	return {
		name,
		ledger,
		ownerStatus: confirmed ? ownerStatus(confirmed.hostPid, confirmed.hostStartTime) : "no-record",
		hostPid: confirmed?.hostPid ?? null,
		clientId: confirmed?.clientId ?? null,
		createdAtMs: confirmed?.createdAtMs ?? null,
		entries,
		bytes,
		truncated,
	};
}

export function scratchReport(parent: string, options: ReportOptions = {}): ScratchReport {
	assertTrustedDirectory(parent, "scratch parent");
	const stamp = directoryStamp(parent);
	const state =
		options.cursor === undefined ? initialCursor(parent, stamp) : decodeCursor(options.cursor, parent, stamp);
	let remaining = options.entriesPerPage ?? 20_000;
	const ledgerBudget = options.ledgerBytesPerPage ?? 4 * 1024 * 1024;
	if (![remaining, ledgerBudget].every((value) => Number.isSafeInteger(value) && value > 0))
		throw new Error("invalid observation page size");
	if (!state.batch.length && !state.parentDone) nextBatch(state, remaining);
	const roots: ScratchRootReport[] = [];
	if (state.batch.length || (state.parentDone && state.ledger.truncated)) {
		ledgerPage(state, ledgerBudget);
		const ledgerPending = !state.ledgerUnreadable && state.ledgerOffset < (state.ledgerFile?.size ?? 0);
		if (!ledgerPending) {
			while (remaining > 0 && state.rootIndex < state.batch.length) {
				const name = state.batch[state.rootIndex];
				const root = join(parent, name);
				if (!state.walk) {
					try {
						state.walk = {
							entries: 0,
							bytes: 0,
							truncated: false,
							stack: [{ name, offset: 0, stamp: directoryStamp(root) }],
						};
					} catch {
						state.coverageIncomplete = true;
						state.rootIndex++;
						remaining--;
						continue;
					}
				}
				remaining -= walkPage(parent, state.walk, remaining);
				if (state.walk.stack.length) break;
				const { entries, bytes, truncated } = state.walk;
				state.coverageIncomplete ||= truncated;
				const ledger = state.ledgerUnreadable ? "unknown" : (state.states[state.rootIndex] ?? "unrecorded");
				roots.push(reportRoot(root, name, ledger, entries, bytes, truncated));
				state.walk = null;
				state.rootIndex++;
			}
			if (state.rootIndex === state.batch.length) {
				state.batch = [];
				state.states = [];
				state.rootIndex = 0;
				state.ledgerOffset = 0;
			}
		}
	}
	const more = !state.parentDone || state.batch.length > 0 || (state.ledger.truncated && !state.ledgerUnreadable);
	const nextCursor = more ? Buffer.from(JSON.stringify(state)).toString("base64url") : undefined;
	return {
		parent,
		roots,
		totals: {
			roots: roots.length,
			bytes: roots.reduce((n, r) => n + r.bytes, 0),
			released: roots.filter((r) => r.ledger === "released").length,
			liveOwner: roots.filter((r) => r.ownerStatus === "live").length,
			noRecord: roots.filter((r) => r.ownerStatus === "no-record").length,
			unknownOwner: roots.filter((r) => r.ownerStatus === "unknown").length,
		},
		ledger: { ...state.ledger, unreadable: state.ledgerUnreadable },
		rootsTruncated: state.coverageIncomplete,
		complete: !more && !state.coverageIncomplete && !state.ledgerUnreadable,
		nextCursor,
	};
}

export function renderScratchReport(report: ScratchReport): string {
	const rows = report.roots.map(
		(r) =>
			`${r.name}  ledger=${r.ledger}  owner=${r.ownerStatus}${r.hostPid ? `(pid ${r.hostPid})` : ""}  entries=${r.entries}${r.truncated ? "+" : ""}  bytes=${r.bytes}`,
	);
	const { totals, ledger } = report;
	return [
		`scratch parent: ${report.parent}`,
		...rows,
		`page: ${totals.roots} roots, ${totals.bytes} allocated bytes, ${totals.released} released, ${totals.liveOwner} live, ${totals.noRecord} without a valid record, ${totals.unknownOwner} unknown`,
		`ledger ${ledger.lines} lines, ${ledger.malformed} malformed${ledger.unreadable ? "; ledger INCOMPLETE" : ledger.truncated ? "; ledger pending" : ""}${report.rootsTruncated ? "; root observations INCOMPLETE" : ""}`,
		...(report.nextCursor
			? [`continue with --cursor ${report.nextCursor}`]
			: [
					report.complete
						? "observation complete"
						: "observation incomplete; start a new observation after resolving errors",
				]),
		"read-only: nothing was created, changed or deleted; deletion is the reaper owner's rule",
	].join("\n");
}

/** The report's default parent, without creating it: `<state home>/pi-shared-host/scratch`. */
export function defaultScratchParentPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const state = defaultStateHome(env);
	return state ? join(state, "pi-shared-host", "scratch") : undefined;
}
