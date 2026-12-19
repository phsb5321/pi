import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "../src/extensions/mcp/atomic-file.ts";

const dirs: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mcp-atomic-file-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
