/**
 * `pi shared-host scratch-report [--scratch-dir D] [--json]`: a READ-ONLY census of the roots a shared host left in its scratch parent. It lists each
 * `seat-*` root with its ledger state (created, released, unrecorded), the owner record's host liveness (live, dead, no-record), and its size by a
 * bounded walk; nothing is created, changed or deleted. Deleting, ageing or taking custody of these roots is the reaper owner's rule, not this host's:
 * no reaper is added here (see the RS8-A RESULT).
 * Bounds: at most 5001 entries scanned in the parent, 20000 entries measured across all roots, and 4 MiB of ledger. A bound hit or skipped
 * unsafe entry is reported as incomplete. Links are not followed in the trusted, cooperative namespace.
 */
import { closeSync, lstatSync, opendirSync, readSync } from "node:fs";
import { join } from "node:path";
import { processAlive, processStartTime } from "../../core/process-identity.ts";
import { SEAT_OWNER_FILE, type SeatOwnerRecord } from "../../core/seat-scratch.ts";
import { assertTrustedDirectory, defaultStateHome, openOwnedRegular } from "../../core/trusted-directory.ts";

export interface ScratchRootReport {
	name: string;
	ledger: "created" | "released" | "unrecorded";
	ownerStatus: "live" | "dead" | "no-record";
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
	totals: { roots: number; bytes: number; released: number; liveOwner: number; noRecord: number };
	ledger: { lines: number; malformed: number; truncated: boolean };
	rootsTruncated: boolean;
}

const MAX_ROOTS = 5000;
const MAX_ENTRIES = 20_000;
const MAX_LEDGER_BYTES = 4 * 1024 * 1024;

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

function ledgerStates(parent: string): {
	states: Map<string, string>;
	lines: number;
	malformed: number;
	truncated: boolean;
} {
	const states = new Map<string, string>();
	const { text, truncated } = readSmall(join(parent, "ledger.jsonl"), MAX_LEDGER_BYTES) ?? {
		text: "",
		truncated: false,
	};
	const complete = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
	let lines = 0;
	let malformed = 0;
	for (const line of complete.split("\n")) {
		if (!line) continue;
		lines++;
		try {
			const row = JSON.parse(line) as { state?: string; root?: string };
			if (typeof row.root === "string" && (row.state === "created" || row.state === "released"))
				states.set(row.root, row.state);
			else malformed++;
		} catch {
			malformed++; // a torn or foreign line: counted, not trusted
		}
	}
	return { states, lines, malformed, truncated };
}

function measure(root: string, limit: number): { entries: number; bytes: number; truncated: boolean } {
	let entries = 0;
	let bytes = 0;
	let truncated = false;
	const stack = [root];
	for (let path = stack.pop(); path !== undefined; path = stack.pop()) {
		if (entries >= limit) return { entries, bytes, truncated: true };
		try {
			const dir = opendirSync(path);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					if (entries >= limit) return { entries, bytes, truncated: true };
					entries++;
					const child = join(path, entry.name);
					try {
						const stat = lstatSync(child);
						bytes += stat.blocks * 512;
						if (stat.isDirectory()) stack.push(child);
					} catch {
						truncated = true; // unreadable or vanished
					}
				}
			} finally {
				dir.closeSync();
			}
		} catch {
			truncated = true;
		}
	}
	return { entries, bytes, truncated };
}

export function scratchReport(parent: string): ScratchReport {
	assertTrustedDirectory(parent, "scratch parent");
	const ledger = ledgerStates(parent);
	const names: string[] = [];
	const dir = opendirSync(parent);
	let rootsTruncated = false;
	let scanned = 0;
	try {
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			if (++scanned > MAX_ROOTS + 1 || names.length >= MAX_ROOTS) {
				rootsTruncated = true;
				break;
			}
			if (!entry.name.startsWith("seat-")) continue;
			if (!entry.isDirectory()) {
				rootsTruncated = true;
				continue;
			}
			names.push(entry.name);
		}
	} finally {
		dir.closeSync();
	}
	let remaining = MAX_ENTRIES;
	const roots: ScratchRootReport[] = names.sort().map((name) => {
		const root = join(parent, name);
		const raw = readSmall(join(root, SEAT_OWNER_FILE), 4096);
		let owner: SeatOwnerRecord | undefined;
		try {
			owner = raw && !raw.truncated ? (JSON.parse(raw.text) as SeatOwnerRecord) : undefined;
		} catch {
			owner = undefined;
		}
		const valid =
			owner?.version === 1 &&
			owner.kind === "pi-shared-host-seat" &&
			owner.root === root &&
			Number.isSafeInteger(owner.hostPid) &&
			owner.hostPid > 0;
		const live =
			valid &&
			owner !== undefined &&
			processAlive(owner.hostPid) &&
			(owner.hostStartTime === null || processStartTime(owner.hostPid) === owner.hostStartTime);
		const size = measure(root, remaining);
		remaining -= size.entries;
		return {
			name,
			ledger: (ledger.states.get(root) as "created" | "released" | undefined) ?? "unrecorded",
			ownerStatus: !valid ? "no-record" : live ? "live" : "dead",
			hostPid: valid && owner ? owner.hostPid : null,
			clientId: valid && owner ? owner.clientId : null,
			createdAtMs: valid && owner ? owner.createdAtMs : null,
			...size,
		};
	});
	return {
		parent,
		roots,
		totals: {
			roots: roots.length,
			bytes: roots.reduce((n, r) => n + r.bytes, 0),
			released: roots.filter((r) => r.ledger === "released").length,
			liveOwner: roots.filter((r) => r.ownerStatus === "live").length,
			noRecord: roots.filter((r) => r.ownerStatus === "no-record").length,
		},
		ledger: { lines: ledger.lines, malformed: ledger.malformed, truncated: ledger.truncated },
		rootsTruncated,
	};
}

export function renderScratchReport(report: ScratchReport): string {
	const rows = report.roots.map(
		(r) =>
			`${r.name}  ledger=${r.ledger}  owner=${r.ownerStatus}${r.hostPid ? `(pid ${r.hostPid})` : ""}  entries=${r.entries}${r.truncated ? "+" : ""}  bytes=${r.bytes}`,
	);
	const { totals } = report;
	return [
		`scratch parent: ${report.parent}`,
		...rows,
		`${totals.roots} roots, ${totals.bytes} bytes on disk (bounded walk), ${totals.released} released, ${totals.liveOwner} with a live host, ${totals.noRecord} without an owner record; ledger ${report.ledger.lines} lines, ${report.ledger.malformed} malformed${report.ledger.truncated ? "; ledger TRUNCATED" : ""}${report.rootsTruncated ? "; root list INCOMPLETE" : ""}`,
		"read-only: nothing was created, changed or deleted; deleting is the reaper owner's rule",
	].join("\n");
}

/** The report's default parent, without creating it: `<state home>/pi-shared-host/scratch`. */
export function defaultScratchParentPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const state = defaultStateHome(env);
	return state ? join(state, "pi-shared-host", "scratch") : undefined;
}
