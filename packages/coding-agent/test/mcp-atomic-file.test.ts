import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withFileLock, writeFileAtomic } from "../src/extensions/mcp/atomic-file.ts";

const dirs: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mcp-atomic-file-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("withFileLock", () => {
	it("runs the action, returns its value and removes the lock", () => {
		const file = path.join(scratch(), "f.json");
		expect(withFileLock(file, () => 42)).toBe(42);
		expect(readdirSync(path.dirname(file))).toEqual([]);
	});

	it("refuses a second holder within the bounded wait, then works once the first has left", () => {
		const file = path.join(scratch(), "f.json");
		const started = Date.now();
		withFileLock(file, () => {
			expect(() => withFileLock(file, () => 1, { waitMs: 150 })).toThrow("another writer holds");
		});
		expect(Date.now() - started).toBeLessThan(2000);
		expect(withFileLock(file, () => "again")).toBe("again");
	});

	it("takes over a lock whose owner process is gone, and one that is older than staleMs", () => {
		const dir = scratch();
		const file = path.join(dir, "f.json");
		writeFileSync(`${file}.lock`, "999999999:dead"); // no such pid
		expect(withFileLock(file, () => "after dead owner", { waitMs: 500 })).toBe("after dead owner");
		writeFileSync(`${file}.lock`, `${process.pid}:alive-but-old`);
		const old = new Date(Date.now() - 120_000);
		utimesSync(`${file}.lock`, old, old);
		expect(withFileLock(file, () => "after stale lock", { waitMs: 500, staleMs: 30_000 })).toBe("after stale lock");
		expect(readdirSync(dir)).toEqual([]);
	});

	it("releases the lock when the action throws", () => {
		const file = path.join(scratch(), "f.json");
		expect(() =>
			withFileLock(file, () => {
				throw new Error("boom");
			}),
		).toThrow("boom");
		expect(readdirSync(path.dirname(file))).toEqual([]);
	});
});

describe("writeFileAtomic", () => {
	it("keeps the mode of an existing file and uses 0600 for a new one, whatever the umask", () => {
		const dir = scratch();
		const existing = path.join(dir, "a.json");
		writeFileSync(existing, "{}");
		chmodSync(existing, 0o640);
		const fresh = path.join(dir, "b.json");
		const old = process.umask(0o277);
		try {
			writeFileAtomic(existing, "1");
			writeFileAtomic(fresh, "2");
		} finally {
			process.umask(old);
		}
		expect(statSync(existing).mode & 0o777).toBe(0o640);
		expect(statSync(fresh).mode & 0o777).toBe(0o600);
		expect(readFileSync(existing, "utf8")).toBe("1");
		expect(readdirSync(dir).sort()).toEqual(["a.json", "b.json"]);
	});
});
