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

	it("creates the parent 0700 and each root exclusively, 0700, with distinct names and a recorded identity", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const one = createSeatScratch(parent, "client/one");
		const two = createSeatScratch(parent, "client/one");
		expect(one.root).not.toBe(two.root);
		expect(one.root.startsWith(`${parent}/seat-client_one-`)).toBe(true);
		expect(existsSync(one.root)).toBe(true);
		expect(one.ino).not.toBe(two.ino);
	});

	it("refuses a parent that is a symlink, group-readable, or relative", async () => {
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

	it("removes exactly one root and refuses anything that is not a seat root under the parent", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const one = createSeatScratch(parent, "a");
		const two = createSeatScratch(parent, "b");
		writeFileSync(join(one.root, "f"), "1");
		writeFileSync(join(two.root, "f"), "2");
		expect(await removeSeatScratch(parent, one)).toEqual({ removed: true });
		expect(existsSync(one.root)).toBe(false);
		expect(existsSync(join(two.root, "f"))).toBe(true);
		expect(await removeSeatScratch(parent, one)).toEqual({ removed: true }); // already gone
		await expect(removeSeatScratch(parent, { ...one, root: join(base, "elsewhere") })).rejects.toThrow(
			"not a seat root",
		);
		await expect(removeSeatScratch(parent, { ...one, root: join(parent, "not-a-seat") })).rejects.toThrow(
			"not a seat root",
		);
	});

	it("leaves a root whose identity changed (swapped for another directory or a symlink)", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		renameSync(made.root, join(base, "moved-away"));
		mkdirSync(made.root, { mode: 0o700 }); // same path, new inode
		writeFileSync(join(made.root, "keep"), "x");
		expect(await removeSeatScratch(parent, made)).toEqual({
			removed: false,
			reason: expect.stringContaining("identity changed"),
		});
		expect(existsSync(join(made.root, "keep"))).toBe(true);
		rmSync(made.root, { recursive: true });
		const foreign = join(base, "foreign");
		mkdirSync(foreign);
		writeFileSync(join(foreign, "keep"), "x");
		symlinkSync(foreign, made.root);
		expect((await removeSeatScratch(parent, made)).removed).toBe(false);
		expect(existsSync(join(foreign, "keep"))).toBe(true);
	});

	it("leaves a root while a detached process has its cwd in it, and removes it once the process is gone", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		const child = spawn("sleep", ["300"], { cwd: made.root, detached: true, stdio: "ignore" });
		children.push(child);
		await new Promise((resolve) => child.once("spawn", resolve));
		expect(await findScratchHolder(made.root)).toContain(`pid ${child.pid} has its cwd in the root`);
		const left = await removeSeatScratch(parent, made);
		expect(left).toEqual({ removed: false, reason: expect.stringContaining(`pid ${child.pid}`) });
		expect(existsSync(made.root)).toBe(true);
		child.kill("SIGKILL");
		await new Promise((resolve) => child.once("exit", resolve));
		expect(await removeSeatScratch(parent, made)).toEqual({ removed: true });
		expect(existsSync(made.root)).toBe(false);
	});

	it("reports an open file under the root as a holder, and a scan over its process limit as 'cannot scan'", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		writeFileSync(join(made.root, "log"), "");
		const child = spawn("sh", ["-c", `exec sleep 300 > ${join(made.root, "log")}`], { cwd: base, stdio: "ignore" });
		children.push(child);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await findScratchHolder(made.root)).toContain("holds fd");
		expect(await findScratchHolder(made.root, { maxProcesses: 1 })).toContain("cannot scan");
	});

	// RS6-A item 1: the scan fails closed, looks at every file, and the identity is checked again after it.
	const enoent = () => Object.assign(new Error("gone"), { code: "ENOENT" });
	const eacces = () => Object.assign(new Error("denied"), { code: "EACCES" });
	/** Two staged processes: pid 111 with the given fd links, pid 112 empty. A link of "ENOENT" or "EACCES" throws it. */
	const staged = (root: string, links: Record<string, string>, onRead?: () => void) => ({
		ops: {
			readdir: (path: string) =>
				path === "/proc" ? ["111", "112"] : path === "/proc/111/fd" ? Object.keys(links) : [],
			readlink: (path: string) => {
				onRead?.();
				if (path === "/proc/111/cwd" || path === "/proc/112/cwd") return "/somewhere/else";
				const link = links[path.split("/").pop() as string];
				if (link === "ENOENT") throw enoent();
				if (link === "EACCES") throw eacces();
				return link ?? root;
			},
			uidOf: () => process.geteuid?.() ?? 0,
		},
	});

	it("a file that vanishes mid-scan skips only itself: a later file of the same process is still counted", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		const links = { "0": "ENOENT", "1": `${made.root}/log` };
		expect(await findScratchHolder(made.root, staged(made.root, links))).toBe("pid 111 holds fd 1 in the root");
	});

	it("an unreadable file does not hide a holder, and with no holder the scan reports it instead of 'clear'", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		expect(
			await findScratchHolder(made.root, staged(made.root, { "0": "EACCES", "1": `${made.root}/log` })),
		).toContain("holds fd 1");
		expect(await findScratchHolder(made.root, staged(made.root, { "0": "EACCES", "1": "/elsewhere" }))).toContain(
			"cannot inspect pid 111",
		);
		expect(
			await removeSeatScratch(parent, made, (root) => findScratchHolder(root, staged(root, { "0": "EACCES" }))),
		).toEqual({
			removed: false,
			reason: expect.stringContaining("cannot inspect"),
		});
		expect(existsSync(made.root)).toBe(true);
	});

	it("a cap is a refusal: too many files in one process, or too much time, leaves the root", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		const many = { "0": "/e", "1": "/e", "2": "/e", "3": "/e" };
		expect(await findScratchHolder(made.root, { ...staged(made.root, many), maxFdsPerProcess: 3 })).toContain(
			"more than 3 open files",
		);
		expect(await findScratchHolder(made.root, { maxMs: 0 })).toContain("longer than 0 ms");
		const left = await removeSeatScratch(parent, made, (root) => findScratchHolder(root, { maxMs: 0 }));
		expect(left.removed).toBe(false);
		expect(existsSync(made.root)).toBe(true);
	});

	it("yields to the event loop between processes (a synchronous scan would not)", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		let loopRan = false;
		setImmediate(() => {
			loopRan = true;
		});
		let ranBeforeFirstRead: boolean | undefined;
		await findScratchHolder(
			made.root,
			staged(made.root, {}, () => {
				ranBeforeFirstRead ??= loopRan;
			}),
		);
		expect(ranBeforeFirstRead).toBe(true);
	});

	it("leaves the root when its identity changes DURING the holder scan", async () => {
		const parent = ensurePrivateDirectory(join(base, "scratch"));
		const made = createSeatScratch(parent, "a");
		const left = await removeSeatScratch(parent, made, async (root) => {
			renameSync(root, join(base, "moved-away"));
			mkdirSync(root, { mode: 0o700 });
			writeFileSync(join(root, "keep"), "x");
			return undefined; // the scan found nothing
		});
		expect(left).toEqual({ removed: false, reason: expect.stringContaining("during the holder scan") });
		expect(existsSync(join(made.root, "keep"))).toBe(true);
	});
});
