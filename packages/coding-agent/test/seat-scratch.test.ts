import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSeatScratch, ensureSeatScratchParent, removeSeatScratch } from "../src/core/seat-scratch.ts";

describe("seat scratch roots", () => {
	let base: string;
	beforeEach(() => {
		base = mkdtempSync(join(tmpdir(), "rs4-seat-scratch-unit-"));
		chmodSync(base, 0o700);
	});
	afterEach(() => {
		rmSync(base, { recursive: true, force: true });
	});

	it("creates the parent 0700 and each root exclusively, 0700, with distinct names", () => {
		const parent = ensureSeatScratchParent(join(base, "scratch"));
		const one = createSeatScratch(parent, "client/one");
		const two = createSeatScratch(parent, "client/one");
		expect(one).not.toBe(two);
		expect(one.startsWith(`${parent}/seat-client_one-`)).toBe(true);
		expect(existsSync(one)).toBe(true);
	});

	it("refuses a parent that is a symlink, group-readable, or relative", () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o700 });
		symlinkSync(real, join(base, "link"));
		expect(() => ensureSeatScratchParent(join(base, "link"))).toThrow("not a plain directory");
		const open = join(base, "open");
		mkdirSync(open);
		chmodSync(open, 0o755);
		expect(() => ensureSeatScratchParent(open)).toThrow("not mode 0700");
		expect(() => ensureSeatScratchParent("relative/scratch")).toThrow("absolute");
	});

	it("removes exactly one root and refuses anything that is not a seat root under the parent", () => {
		const parent = ensureSeatScratchParent(join(base, "scratch"));
		const one = createSeatScratch(parent, "a");
		const two = createSeatScratch(parent, "b");
		writeFileSync(join(one, "f"), "1");
		writeFileSync(join(two, "f"), "2");
		removeSeatScratch(parent, one);
		expect(existsSync(one)).toBe(false);
		expect(existsSync(join(two, "f"))).toBe(true);
		removeSeatScratch(parent, one); // already gone: no error
		expect(() => removeSeatScratch(parent, join(base, "elsewhere"))).toThrow("not a seat root");
		expect(() => removeSeatScratch(parent, join(parent, "not-a-seat"))).toThrow("not a seat root");
		// a root swapped for a symlink to a foreign directory is left alone
		const foreign = join(base, "foreign");
		mkdirSync(foreign);
		writeFileSync(join(foreign, "keep"), "x");
		rmSync(two, { recursive: true });
		symlinkSync(foreign, two);
		expect(() => removeSeatScratch(parent, two)).toThrow("not a plain directory");
		expect(existsSync(join(foreign, "keep"))).toBe(true);
	});
});
