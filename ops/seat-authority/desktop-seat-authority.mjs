/**
 * desktop-seat-authority.mjs — the real seat authority for THIS desktop's own seats.
 *
 * The shared pilot host refuses to start without an authority ("this host mints no provider
 * admission"). This module is that authority for the seats this launcher owns. It is preloaded
 * (`node --import <this file> <host entry>`), so the host never loads an authority itself and no
 * socket client can configure it.
 *
 * Source of truth: the launcher's own seat records — one JSON file per seat under
 * `$PI_SEAT_RECORDS_DIR` (default `~/.local/state/pi-seat-sleep`), written by
 * `modules/home/lib/pi-seat-sleep.sh` with `sessionFile`, `model` ("provider/id"), `thinking`,
 * `sessionId`, `cwd`, `paneId`. Nothing else is ever consulted:
 *   - never a prompt, never transcript content, never a shared default;
 *   - a seat with no record is refused (`undefined`), not defaulted;
 *   - a record without a well-formed `model` is refused;
 *   - two records that name one session file with different assignments make that seat ambiguous,
 *     and an ambiguous seat is refused.
 *
 * `api` is pinned from the pinned catalog data when that provider/model pair exists there; when it
 * does not (a lane the catalog does not carry), the binding omits `api` and the host pins its own
 * runtime's api for the assigned model, which the invocation fence then enforces. The authority never
 * guesses an api and never invents a model.
 *
 * Each seat's `authorize` is its own closure over its own canonical session file. It re-reads that
 * seat's record on every check, so it is a CURRENT authority: a record that changed or vanished
 * refuses, and an invocation for another seat's provider or model is refused even before the fence.
 */
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { configurePilotHostAuthority } from "/home/notroot/.gitbutler-worktrees/pi-upstream/seat-authority/packages/coding-agent/dist/modes/shared-host/pilot-host.js";

const RECORDS_DIR = process.env.PI_SEAT_RECORDS_DIR ?? join(homedir(), ".local", "state", "pi-seat-sleep");
const CATALOG_DIR =
	process.env.PI_SEAT_CATALOG_DIR ??
	"/home/notroot/.gitbutler-worktrees/pi-upstream/seat-authority/packages/ai/src/providers/data";

/** `provider/id`, exactly what the launcher writes into `model`. */
const MODEL = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
/** The launcher itself requires a lowercase word here. */
const THINKING = /^[a-z]*$/;

/** The canonical path the host's admitted open path produced: parent resolved, name kept. */
function canonical(file) {
	try {
		return join(realpathSync(dirname(file)), basename(file));
	} catch {
		return file;
	}
}

function parseRecord(path) {
	let raw;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
	if (!raw || typeof raw !== "object") return undefined;
	const sessionFile = raw.sessionFile;
	const model = raw.model;
	if (typeof sessionFile !== "string" || !sessionFile.startsWith("/")) return undefined;
	if (typeof model !== "string") return undefined;
	const match = MODEL.exec(model);
	if (!match) return undefined;
	const thinking = raw.thinking === undefined || raw.thinking === null || raw.thinking === "" ? undefined : String(raw.thinking);
	if (thinking !== undefined && !THINKING.test(thinking)) return undefined;
	return {
		path,
		sessionFile: canonical(sessionFile),
		provider: match[1],
		model: match[2],
		thinking,
		sessionId: typeof raw.sessionId === "string" ? raw.sessionId : undefined,
		paneId: typeof raw.paneId === "string" ? raw.paneId : undefined,
	};
}

/** Every launcher record that names `canonicalFile`, read fresh. */
function recordsFor(canonicalFile) {
	let names;
	try {
		names = readdirSync(RECORDS_DIR);
	} catch {
		return [];
	}
	const found = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const record = parseRecord(join(RECORDS_DIR, name));
		if (record && record.sessionFile === canonicalFile) found.push(record);
	}
	return found;
}

/** The seat's assignment, or undefined when it is unrecorded, malformed or ambiguous. */
function assignmentFor(canonicalFile) {
	const found = recordsFor(canonicalFile);
	if (found.length === 0) return undefined;
	const first = found[0];
	for (const other of found) {
		if (other.provider !== first.provider || other.model !== first.model || other.thinking !== first.thinking)
			return undefined; // ambiguous: two launcher records disagree about this seat
	}
	return first;
}

/** The api the pinned catalog gives this exact provider/model pair, or undefined when it has none. */
function catalogApi(provider, model) {
	let names;
	try {
		names = readdirSync(CATALOG_DIR);
	} catch {
		return undefined;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		let data;
		try {
			data = JSON.parse(readFileSync(join(CATALOG_DIR, name), "utf8"));
		} catch {
			continue;
		}
		for (const group of Object.values(data ?? {})) {
			if (!group || typeof group !== "object") continue;
			for (const entry of Object.values(group)) {
				if (entry && typeof entry === "object" && entry.provider === provider && entry.id === model) {
					return typeof entry.api === "string" ? entry.api : undefined;
				}
			}
		}
	}
	return undefined;
}

/** This seat's own current authority. Never shared between seats. */
function seatAuthority(canonicalFile, expected) {
	return (invocation) => {
		const current = assignmentFor(canonicalFile);
		if (!current) return false; // the launcher's record is gone or no longer agrees
		if (current.provider !== expected.provider || current.model !== expected.model) return false;
		if (current.thinking !== expected.thinking) return false;
		if (invocation.provider !== expected.provider || invocation.model !== expected.model) return false;
		if (expected.api !== undefined && invocation.api !== expected.api) return false;
		return true;
	};
}

/** The resolver the host calls for the canonical seat identity its admitted open path produced. */
export function resolveSeatBinding(seat) {
	const canonicalFile = canonical(seat.sessionFile);
	const assignment = assignmentFor(canonicalFile);
	if (!assignment) return undefined; // unrecorded, malformed or ambiguous seat: refused
	const api = catalogApi(assignment.provider, assignment.model);
	const expected = { provider: assignment.provider, model: assignment.model, thinking: assignment.thinking, api };
	return {
		provider: expected.provider,
		model: expected.model,
		...(expected.api === undefined ? {} : { api: expected.api }),
		...(expected.thinking === undefined ? {} : { thinking: expected.thinking }),
		authorize: seatAuthority(canonicalFile, expected),
	};
}

configurePilotHostAuthority(resolveSeatBinding);
