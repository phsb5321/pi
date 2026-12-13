/**
 * RS8-A item 4: every root carries an ownership record, the host caps what it retains, and `scratch-report` lists the roots READ-ONLY.
 * The host never deletes; nothing here may change a byte of the tree it reports on.
 */
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processStartTime } from "../src/core/process-identity.ts";
import {
	countRetainedRoots,
	createRecordedSeatScratch,
	ensurePrivateDirectory,
	recordSeatScratch,
	SEAT_OWNER_FILE,
	type SeatOwnerRecord,
} from "../src/core/seat-scratch.ts";
import { renderScratchReport, scratchReport } from "../src/modes/shared-host/scratch-report.ts";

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

describe("scratch ownership records, the retention count and the read-only report", () => {
	let base: string;
	let parent: string;
	beforeEach(() => {
		base = mkdtempSync(join(process.env.XDG_RUNTIME_DIR ?? "/dev/shm", "rs8-report-"));
		chmodSync(base, 0o700);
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
			hostStartTime: processStartTime(process.pid) ?? null,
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

	it("countRetainedRoots counts seat roots and stops past its limit", () => {
		for (let i = 0; i < 5; i++) createRecordedSeatScratch(parent, `s${i}`);
		expect(countRetainedRoots(parent, 100)).toBe(5);
		expect(countRetainedRoots(parent, 2)).toBe(3); // limit + 1: enough to know the cap is reached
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

	it("flags a ledger over the byte limit without treating its cut-off line as a record", () => {
		const seat = createRecordedSeatScratch(parent, "seat");
		appendFileSync(
			join(parent, "ledger.jsonl"),
			`{"state":"released","root":${JSON.stringify(seat.root)},"note":"${"é".repeat(2_200_000)}"}\n`,
		);
		const report = scratchReport(parent);
		expect(report.ledger).toMatchObject({ lines: 1, truncated: true });
		expect(report.roots[0].ledger).toBe("created");
		expect(renderScratchReport(report)).toContain("ledger TRUNCATED");
	});

	it("does not inspect an external root through a seat symlink", () => {
		const otherParent = ensurePrivateDirectory(join(base, "other"));
		const outside = createRecordedSeatScratch(otherParent, "outside");
		symlinkSync(outside.root, join(parent, "seat-link"));
		const report = scratchReport(parent);
		expect(report.roots).toEqual([]);
		expect(report.rootsTruncated).toBe(true);
	});

	it("a reused pid is told from the host by its start time; an untrusted parent is refused", () => {
		const made = createRecordedSeatScratch(parent, "reused");
		const record = JSON.parse(readFileSync(join(made.root, SEAT_OWNER_FILE), "utf8")) as SeatOwnerRecord;
		writeFileSync(join(made.root, SEAT_OWNER_FILE), `${JSON.stringify({ ...record, hostStartTime: "1" })}\n`); // this pid is alive, but not the process that wrote it
		expect(scratchReport(parent).roots[0].ownerStatus).toBe("dead");
		chmodSync(parent, 0o755);
		expect(() => scratchReport(parent)).toThrow("not mode 0700");
	});
});
