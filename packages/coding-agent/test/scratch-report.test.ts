/**
 * Every root carries an ownership record, and the paged scratch report observes without changing the tree.
 * The host never deletes; nothing here may change a byte of the tree it reports on.
 */
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as processIdentity from "../src/core/process-identity.ts";
import {
	createRecordedSeatScratch,
	ensurePrivateDirectory,
	recordSeatScratch,
	SEAT_OWNER_FILE,
	type SeatOwnerRecord,
} from "../src/core/seat-scratch.ts";
import { renderScratchReport, scratchReport } from "../src/modes/shared-host/scratch-report.ts";
import { makeTrustedRoot } from "./fixtures/trusted-root.ts";

/** One hash over every path, mode, size and content below `dir`: a read-only report must leave it unchanged. */
function treeHash(dir: string): string {
	const hash = createHash("sha256");
	const walk = (path: string) => {
		for (const name of readdirSync(path).sort()) {
			const entry = join(path, name);
			const stat = statSync(entry);
			hash.update(`${entry}|${stat.mode}|${stat.size}|${stat.mtimeMs}\n`);
			if (stat.isDirectory()) walk(entry);
			else hash.update(readFileSync(entry));
		}
	};
	walk(dir);
	return hash.digest("hex");
}

describe("scratch ownership records and the read-only report", () => {
	let base: string;
	let parent: string;
	beforeEach(() => {
		base = makeTrustedRoot("rs8-report-"); // the product refuses a parent under a sticky /dev/shm or /tmp
		parent = ensurePrivateDirectory(join(base, "scratch"));
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	it("every root holds a 0600 owner record: host pid, host start time, seat id, created-at; it is not the reaper's marker", () => {
		const made = createRecordedSeatScratch(parent, "seat/one");
		const file = join(made.root, SEAT_OWNER_FILE);
		const record = JSON.parse(readFileSync(file, "utf8")) as SeatOwnerRecord;
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(record).toMatchObject({
			version: 1,
			kind: "pi-shared-host-seat",
			hostPid: process.pid,
			hostStartTime: processIdentity.processStartTime(process.pid) ?? null,
			clientId: "seat/one",
			root: made.root,
		});
		expect(Date.now() - record.createdAtMs).toBeLessThan(10_000);
		expect(SEAT_OWNER_FILE).not.toBe(".pi-artifact-owner.json"); // another name, so the existing reaper never mistakes a seat root for its own
		expect(record).not.toHaveProperty("cgroupHash");
		expect(record).not.toHaveProperty("token");
	});

	it("a root whose record cannot be written is not kept (no owner file, no directory)", () => {
		const made = createRecordedSeatScratch(parent, "ok");
		mkdirSync(join(parent, "ledger.jsonl.dir"));
		rmSync(join(parent, "ledger.jsonl"));
		mkdirSync(join(parent, "ledger.jsonl")); // a directory where the ledger belongs: the 'created' line fails after the owner record was written
		expect(() => createRecordedSeatScratch(parent, "second")).toThrow();
		expect(readdirSync(parent).filter((n) => n.startsWith("seat-"))).toEqual([made.root.slice(parent.length + 1)]);
	});

	it("the report lists ledger state, owner liveness, entries and bytes, and changes nothing", () => {
		const live = createRecordedSeatScratch(parent, "live");
		writeFileSync(join(live.root, "out.txt"), "x".repeat(10_000));
		const released = createRecordedSeatScratch(parent, "released");
		recordSeatScratch(parent, released, "released");
		const dead = createRecordedSeatScratch(parent, "dead");
		const deadPid = 2_000_000_000; // not a pid that exists
		writeFileSync(
			join(dead.root, SEAT_OWNER_FILE),
			`${JSON.stringify({ version: 1, kind: "pi-shared-host-seat", hostPid: deadPid, hostStartTime: "1", clientId: "dead", root: dead.root, createdAtMs: 1 })}\n`,
		);
		const bare = join(parent, "seat-bare-0000000000000000");
		mkdirSync(bare, { mode: 0o700 }); // a root from an older host: no owner record, no ledger line
		writeFileSync(join(parent, "ledger.jsonl"), `${readFileSync(join(parent, "ledger.jsonl"), "utf8")}{"torn line\n`);
		const before = treeHash(parent);
		const report = scratchReport(parent);
		const after = treeHash(parent);
		expect(after).toBe(before);
		const by = Object.fromEntries(report.roots.map((r) => [r.clientId ?? r.name, r]));
		expect(by.live).toMatchObject({ ledger: "created", ownerStatus: "live", hostPid: process.pid });
		expect(by.live.bytes).toBeGreaterThanOrEqual(10_000);
		expect(by.released).toMatchObject({ ledger: "released", ownerStatus: "live" });
		expect(by.dead).toMatchObject({ ledger: "created", ownerStatus: "dead", hostPid: deadPid });
		expect(by["seat-bare-0000000000000000"]).toMatchObject({ ledger: "unrecorded", ownerStatus: "no-record" });
		expect(report.totals).toMatchObject({ roots: 4, released: 1, liveOwner: 2, noRecord: 1 });
		expect(report.ledger.malformed).toBe(1); // the torn line is counted, not trusted
		expect(renderScratchReport(report)).toContain("nothing was created, changed or deleted");
	});

	it("does not credit a cut-off line; a later page reads a complete multibyte record beyond the old byte limit", () => {
		const seat = createRecordedSeatScratch(parent, "seat");
		appendFileSync(
			join(parent, "ledger.jsonl"),
			`{"state":"released","root":${JSON.stringify(seat.root)},"note":"${"é".repeat(2_200_000)}"}\n`,
		);
		const report = scratchReport(parent, { ledgerBytesPerPage: 128 });
		expect(report.ledger).toMatchObject({ lines: 1, truncated: true });
		expect(report.roots).toEqual([]);
		expect(renderScratchReport(report)).toContain("ledger pending");
		const finished = scratchReport(parent, { ledgerBytesPerPage: 128, cursor: report.nextCursor });
		expect(finished.ledger).toMatchObject({ lines: 2, malformed: 0, truncated: false });
		expect(finished.roots[0].ledger).toBe("released");
		expect(finished.nextCursor).toBeUndefined();
	});

	it("does not inspect an external root through a seat symlink", () => {
		const otherParent = ensurePrivateDirectory(join(base, "other"));
		const outside = createRecordedSeatScratch(otherParent, "outside");
		symlinkSync(outside.root, join(parent, "seat-link"));
		const report = scratchReport(parent);
		expect(report.roots).toEqual([]);
		expect(report.rootsTruncated).toBe(true);
	});

	it("a mismatched process observation stays unknown; an untrusted parent is refused", () => {
		const made = createRecordedSeatScratch(parent, "reused");
		const record = JSON.parse(readFileSync(join(made.root, SEAT_OWNER_FILE), "utf8")) as SeatOwnerRecord;
		writeFileSync(join(made.root, SEAT_OWNER_FILE), `${JSON.stringify({ ...record, hostStartTime: "1" })}\n`); // this pid is alive, but not the process that wrote it
		expect(scratchReport(parent).roots[0].ownerStatus).toBe("unknown");
		chmodSync(parent, 0o755);
		expect(() => scratchReport(parent)).toThrow("not mode 0700");
	});

	it("does not treat unavailable process identity or an indeterminate PID probe as dead or live", () => {
		const made = createRecordedSeatScratch(parent, "unknown");
		const file = join(made.root, SEAT_OWNER_FILE);
		const record = JSON.parse(readFileSync(file, "utf8")) as SeatOwnerRecord;
		writeFileSync(file, JSON.stringify({ ...record, hostStartTime: null }));
		expect(scratchReport(parent).roots[0].ownerStatus).toBe("unknown");
		writeFileSync(file, JSON.stringify(record));
		const startTime = vi.spyOn(processIdentity, "processStartTime").mockReturnValue(undefined);
		try {
			expect(scratchReport(parent).roots[0].ownerStatus).toBe("unknown");
		} finally {
			startTime.mockRestore();
		}
		const probe = vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("indeterminate"), { code: "EIO" });
		});
		try {
			expect(scratchReport(parent).roots[0].ownerStatus).toBe("unknown");
		} finally {
			probe.mockRestore();
		}
	});

	it("continues a ledger and nested tree across pages without omissions, double counts or writes", () => {
		const roots = ["one", "two", "three"].map((id) => createRecordedSeatScratch(parent, id));
		const [a, b] = roots;
		mkdirSync(join(a.root, "nested"));
		for (let i = 0; i < 6; i++) writeFileSync(join(a.root, "nested", `out-${i}`), "é".repeat(i * 1000));
		recordSeatScratch(parent, b, "released");
		const before = treeHash(parent);
		const pages = [scratchReport(parent, { entriesPerPage: 2, ledgerBytesPerPage: 128 })];
		expect(pages[0].nextCursor).toBeTruthy();
		for (let i = 0; pages.at(-1)?.nextCursor && i < 40; i++) {
			pages.push(
				scratchReport(parent, { entriesPerPage: 2, ledgerBytesPerPage: 128, cursor: pages.at(-1)?.nextCursor }),
			);
		}
		const last = pages.at(-1)!;
		expect(last.nextCursor).toBeUndefined();
		expect(last.ledger).toMatchObject({ lines: 4, malformed: 0, truncated: false });
		const found = pages.flatMap((page) => page.roots);
		expect(found.map((row) => row.clientId).sort()).toEqual(["one", "three", "two"]);
		expect(found.find((row) => row.clientId === "one")?.entries).toBe(8);
		expect(found.find((row) => row.clientId === "two")?.ledger).toBe("released");
		expect(last.rootsTruncated).toBe(false);
		expect(last.complete).toBe(true);
		expect(treeHash(parent)).toBe(before);
	});

	it("resumes the frozen append-only ledger prefix and sees later appends only in a new observation", () => {
		const first = createRecordedSeatScratch(parent, "first");
		createRecordedSeatScratch(parent, "second");
		const started = scratchReport(parent, { ledgerBytesPerPage: 1 });
		expect(started.nextCursor).toBeTruthy();
		recordSeatScratch(parent, first, "released");
		const resumed = scratchReport(parent, { cursor: started.nextCursor });
		expect(resumed.ledger.lines).toBe(2);
		expect(resumed.roots.find((row) => row.clientId === "first")?.ledger).toBe("created");
		expect(scratchReport(parent).roots.find((row) => row.clientId === "first")?.ledger).toBe("released");
	});

	it("a non-regular ledger stays unknown and is not reported as an empty complete history", () => {
		const made = createRecordedSeatScratch(parent, "seat");
		rmSync(join(parent, "ledger.jsonl"));
		mkdirSync(join(parent, "ledger.jsonl"));
		const report = scratchReport(parent);
		expect(report.ledger.unreadable).toBe(true);
		expect(report.roots.find((row) => row.name === made.root.slice(parent.length + 1))?.ledger).toBe("unknown");
		expect(report.complete).toBe(false);
	});

	it("observes beyond the former 5000-root cutoff without dropping or duplicating roots", () => {
		const count = 5002;
		for (let i = 0; i < count; i++) mkdirSync(join(parent, `seat-${i}`));
		let page = scratchReport(parent);
		const names = [];
		for (let i = 0; i < 100; i++) {
			names.push(...page.roots.map((root) => root.name));
			if (!page.nextCursor) break;
			page = scratchReport(parent, { cursor: page.nextCursor });
		}
		expect(page.complete).toBe(true);
		expect(names).toHaveLength(count);
		expect(new Set(names).size).toBe(count);
	});

	it("does not resume a cursor in another parent or through a replaced unfinished directory", () => {
		const made = createRecordedSeatScratch(parent, "seat");
		const child = join(made.root, "child");
		mkdirSync(child);
		for (let i = 0; i < 4; i++) writeFileSync(join(child, String(i)), "x");
		let result = scratchReport(parent, { entriesPerPage: 1 });
		for (let i = 0; i < 3; i++) result = scratchReport(parent, { entriesPerPage: 1, cursor: result.nextCursor });
		const cursor = result.nextCursor;
		expect(cursor).toBeTruthy();
		expect(() => scratchReport(parent, { cursor: "invalid" })).toThrow(/cursor/i);
		const state = JSON.parse(Buffer.from(cursor!, "base64url").toString("utf8"));
		state.walk.stack[0].name = "../other";
		expect(() => scratchReport(parent, { cursor: Buffer.from(JSON.stringify(state)).toString("base64url") })).toThrow(
			/cursor/i,
		);
		const other = ensurePrivateDirectory(join(base, "other"));
		expect(() => scratchReport(other, { cursor })).toThrow(/cursor/i);
		rmSync(child, { recursive: true });
		symlinkSync(other, child);
		expect(() => scratchReport(parent, { cursor })).toThrow(/cursor|directory changed/i);
	});
});
