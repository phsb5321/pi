import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createSeatScratch,
	ensurePrivateDirectory,
	findScratchHolder,
	removeSeatScratch,
} from "../src/core/seat-scratch.ts";

describe("seat scratch roots", () => {
	let base: string;
	const children: Array<ReturnType<typeof spawn>> = [];
	beforeEach(() => {
		base = mkdtempSync(join(tmpdir(), "rs4-seat-scratch-unit-"));
		chmodSync(base, 0o700);
	});
	afterEach(() => {
		for (const child of children.splice(0)) child.kill("SIGKILL");
		rmSync(base, { recursive: true, force: true });
	});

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

	it("removes exactly one root and refuses anything that is not a seat root under the parent", () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const one = createSeatScratch(parent, "a");
		const two = createSeatScratch(parent, "b");
		writeFileSync(join(one.root, "f"), "1");
		writeFileSync(join(two.root, "f"), "2");
		expect(removeSeatScratch(parent, one)).toEqual({ removed: true });
		expect(existsSync(one.root)).toBe(false);
		expect(existsSync(join(two.root, "f"))).toBe(true);
		expect(removeSeatScratch(parent, one)).toEqual({ removed: true }); // already gone
		expect(() => removeSeatScratch(parent, { ...one, root: join(base, "elsewhere") })).toThrow("not a seat root");
		expect(() => removeSeatScratch(parent, { ...one, root: join(parent, "not-a-seat") })).toThrow("not a seat root");
	});

	it("leaves a root whose identity changed (swapped for another directory or a symlink)", () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		renameSync(made.root, join(base, "moved-away"));
		mkdirSync(made.root, { mode: 0o700 }); // same path, new inode
		writeFileSync(join(made.root, "keep"), "x");
		expect(removeSeatScratch(parent, made)).toEqual({
			removed: false,
			reason: expect.stringContaining("identity changed"),
		});
		expect(existsSync(join(made.root, "keep"))).toBe(true);
		rmSync(made.root, { recursive: true });
		const foreign = join(base, "foreign");
		mkdirSync(foreign);
		writeFileSync(join(foreign, "keep"), "x");
		symlinkSync(foreign, made.root);
		expect(removeSeatScratch(parent, made).removed).toBe(false);
		expect(existsSync(join(foreign, "keep"))).toBe(true);
	});

	it("leaves a root while a detached process has its cwd in it, and removes it once the process is gone", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		const child = spawn("sleep", ["300"], { cwd: made.root, detached: true, stdio: "ignore" });
		children.push(child);
		await new Promise((resolve) => child.once("spawn", resolve));
		expect(findScratchHolder(made.root)).toContain(`pid ${child.pid} has its cwd in the root`);
		const left = removeSeatScratch(parent, made);
		expect(left).toEqual({ removed: false, reason: expect.stringContaining(`pid ${child.pid}`) });
		expect(existsSync(made.root)).toBe(true);
		child.kill("SIGKILL");
		await new Promise((resolve) => child.once("exit", resolve));
		expect(removeSeatScratch(parent, made)).toEqual({ removed: true });
		expect(existsSync(made.root)).toBe(false);
	});

	it("reports an open file under the root as a holder, and a scan over its process limit as 'cannot scan'", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		writeFileSync(join(made.root, "log"), "");
		const child = spawn("sh", ["-c", `exec sleep 300 > ${join(made.root, "log")}`], { cwd: base, stdio: "ignore" });
		children.push(child);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(findScratchHolder(made.root)).toContain("holds fd");
		expect(findScratchHolder(made.root, { limit: 1 })).toContain("cannot scan");
	});
});
