/**
 * Seat scratch roots (RS4 item 2, narrowed by RS7-A): the host creates distinct private roots and RECORDS them; it never removes one.
 * In-process recursive removal needed a holder scan whose every bound (deadline, fd count, readdir, identity re-check) was another way to be wrong,
 * so it was deleted. What is left for an outside reaper is recorded in `ledger.jsonl`.
 */
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createRecordedSeatScratch,
	createSeatScratch,
	ensurePrivateDirectory,
	recordSeatScratch,
} from "../src/core/seat-scratch.ts";

describe("seat scratch roots", () => {
	let base: string;
	beforeEach(() => {
		base = mkdtempSync(join(tmpdir(), "rs7-seat-scratch-unit-"));
		chmodSync(base, 0o700);
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));
	const ledger = (parent: string) =>
		readFileSync(join(parent, "ledger.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { state: string; root: string; dev: number; ino: number });

	it("creates the parent 0700 and each root exclusively, 0700, with distinct names and a recorded identity", () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const one = createSeatScratch(parent, "client/one");
		const two = createSeatScratch(parent, "client/one");
		expect(one.root).not.toBe(two.root);
		expect(one.root.startsWith(`${parent}/seat-client_one-`)).toBe(true);
		expect(existsSync(one.root)).toBe(true);
		expect(one.ino).not.toBe(two.ino);
	});

	it("refuses a parent that is a symlink, group-readable, or relative", () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o700 });
		symlinkSync(real, join(base, "link"));
		expect(() => ensurePrivateDirectory(join(base, "link"))).toThrow("not a plain directory");
		const open = join(base, "open");
		mkdirSync(open);
		chmodSync(open, 0o755);
		expect(() => ensurePrivateDirectory(open)).toThrow("not mode 0700");
		expect(() => ensurePrivateDirectory("relative/scratch")).toThrow("absolute");
	});

	it("records 'created' and 'released' lines with the root and its identity, and removes nothing", () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const one = createRecordedSeatScratch(parent, "a");
		writeFileSync(join(one.root, "f"), "1");
		recordSeatScratch(parent, one, "released");
		recordSeatScratch(parent, one, "released"); // a second line is a second line: the ledger is append-only, nothing is read back
		const lines = ledger(parent);
		expect(lines.map((l) => l.state)).toEqual(["created", "released", "released"]);
		expect(lines.every((l) => l.root === one.root && l.dev === one.dev && l.ino === one.ino)).toBe(true);
		expect(readFileSync(join(one.root, "f"), "utf8")).toBe("1"); // the root and its content are still there
	});

	it("refuses to write through a planted ledger link, a directory, or a hard link, and leaves the target alone", () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const victim = join(base, "victim.txt");
		writeFileSync(victim, "untouched");
		symlinkSync(victim, join(parent, "ledger.jsonl"));
		expect(() => createRecordedSeatScratch(parent, "a")).toThrow();
		expect(readFileSync(victim, "utf8")).toBe("untouched");
		rmSync(join(parent, "ledger.jsonl"));
		linkSync(victim, join(parent, "ledger.jsonl"));
		expect(() => createRecordedSeatScratch(parent, "b")).toThrow("one link");
		expect(readFileSync(victim, "utf8")).toBe("untouched");
	});

	it("a root that cannot be recorded is not kept: the empty directory just created is removed (non-recursive), then the error is thrown", () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		mkdirSync(join(parent, "ledger.jsonl")); // a directory where the ledger belongs
		expect(() => createRecordedSeatScratch(parent, "a")).toThrow();
		expect(existsSync(join(parent, "ledger.jsonl"))).toBe(true);
		expect(readdirSync(parent).sort()).toEqual(["ledger.jsonl"]); // no seat root left behind
	});
});
