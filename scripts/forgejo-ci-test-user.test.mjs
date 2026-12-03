import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = join(dirname(fileURLToPath(import.meta.url)), "forgejo-ci-test-user.sh");
const clean = (path) => execFileSync("bash", [script, "--sanitize-path", path], { encoding: "utf8" }).trimEnd();

test("CI test-user PATH preserves accessible absolute directories and deduplicates", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-path-"));
	try {
		const a = join(root, "a");
		const b = join(root, "b");
		mkdirSync(a);
		mkdirSync(b);
		assert.equal(clean(`${a}::relative:${root}/missing:${b}:${a}`), `${a}:${b}`);
		assert.equal(spawnSync("bash", [script, "--sanitize-path", "relative::/no-such-ci-path-560"]).status, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("untraversable PATH causes EACCES and sanitized PATH restores ENOENT", {
	skip: process.platform === "win32" || process.getuid?.() === 0,
}, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-path-"));
	const inaccessible = join(root, "private");
	const accessible = join(root, "public");
	mkdirSync(inaccessible);
	mkdirSync(accessible);
	try {
		chmodSync(inaccessible, 0);
		const miss = "pi-command-that-does-not-exist-11085";
		const original = `${inaccessible}:${accessible}`;
		assert.equal(spawnSync(miss, [], { env: { PATH: original } }).error?.code, "EACCES");
		const sanitized = clean(original);
		assert.equal(sanitized, accessible);
		assert.equal(spawnSync(miss, [], { env: { PATH: sanitized } }).error?.code, "ENOENT");
	} finally {
		chmodSync(inaccessible, 0o700);
		rmSync(root, { recursive: true, force: true });
	}
});
