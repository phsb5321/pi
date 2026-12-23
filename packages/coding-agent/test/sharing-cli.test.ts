import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSharingAsset, sharingAssetsDir } from "../src/sharing/asset-paths.ts";
import { runSharingCommand } from "../src/sharing/cli.ts";
import { cacheDir, cacheDirSync, sharedBootPreloadPath } from "../src/sharing/shared-boot.ts";

const hasPython = spawnSync("python3", ["--version"]).status === 0;

describe("pi sharing", () => {
	let tempDir: string;
	let printed: string;
	let complained: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-sharing-cli-"));
		vi.stubEnv("PI_SHARING_PYTHON", undefined);
		printed = "";
		complained = "";
		vi.spyOn(process.stdout, "write").mockImplementation((text) => {
			printed += String(text);
			return true;
		});
		vi.spyOn(process.stderr, "write").mockImplementation((text) => {
			complained += String(text);
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** Runs a command with the tool's output in a file, and returns the exit code and what the tool printed. */
	async function runCaptured(args: string[]): Promise<{ code: number; output: string }> {
		const file = join(tempDir, "output");
		const fd = openSync(file, "w");
		try {
			const code = await runSharingCommand(args, { stdio: ["ignore", fd, fd] });
			return { code, output: readFileSync(file, "utf8") };
		} finally {
			closeSync(fd);
		}
	}

	it("finds every bundled tool", () => {
		for (const asset of [
			"README.md",
			"SKILL.md",
			"sharing-trial.py",
			"shared_meter/shared_meter.py",
			"artifact-share/artifact_share.py",
			"artifact-share/ashare",
			"artifact-share/SPEC.md",
			"cmd-broker/cmdbd.py",
			"cmd-broker/cmdb.py",
			"cmd-broker/cmdb_client.py",
			"cmd-broker/cmdb_daemon.py",
			"cmd-broker/cmdb_rules.py",
			"cmd-broker/cmdb_tree.py",
			"cmd-broker/cmdb_audit.py",
			"req-cache/req_cache.py",
			"req-cache/req_cache_key.py",
			"req-cache/req_cache_client.py",
			"shared-boot/cache_dir.py",
			"shared-boot/preload.mjs",
			"uplink/uplink.mjs",
			"uplink/client.mjs",
			"uplink/seat.mjs",
			"uplink/mock_upstream.mjs",
			"uplink/CONTRACT.md",
		]) {
			expect(existsSync(resolveSharingAsset(asset)), asset).toBe(true);
		}
		expect(resolveSharingAsset("uplink/uplink.mjs")).toBe(join(sharingAssetsDir(), "uplink", "uplink.mjs"));
		expect(sharedBootPreloadPath()).toBe(join(sharingAssetsDir(), "shared-boot", "preload.mjs"));
	});

	it("doctor --json reports the tools as one JSON object and exits 0", async () => {
		expect(await runSharingCommand(["doctor", "--json"])).toBe(0);

		expect(printed.endsWith("\n")).toBe(true);
		const report = JSON.parse(printed);
		expect(Object.keys(report)).toEqual(["node", "python", "assetsDir", "assets", "assetsOk", "env"]);
		expect(report.node).toBe(process.version);
		expect(report.python).toMatchObject({ command: "python3", available: hasPython });
		expect(report.assetsDir).toBe(sharingAssetsDir());
		expect(report.assetsOk).toBe(true);
		expect(report.assets).toEqual({
			"shared_meter.py": true,
			"artifact_share.py": true,
			"cmdbd.py": true,
			"req_cache.py": true,
			"sharing-trial.py": true,
			"uplink.mjs": true,
			"preload.mjs": true,
		});
		expect(Object.keys(report.env)).toEqual(["PI_SHARED_FETCH", "PI_SHARED_TEXT_ARENA", "PI_SHARED_HOST_PACKAGE"]);
	});

	it("doctor prints a table and still exits 0 when Python is missing", async () => {
		vi.stubEnv("PI_SHARING_PYTHON", join(tempDir, "no-such-python"));
		expect(await runSharingCommand(["doctor"])).toBe(0);

		expect(printed).toContain(process.version);
		expect(printed).toContain("not found");
		expect(printed).toMatch(/uplink\.mjs\s+ok/);
	});

	it.skipIf(!hasPython)("boot dir prints the compile cache directory of a tree", async () => {
		const root = join(tempDir, "cache");
		const tree = join(tempDir, "tree");
		mkdirSync(join(tree, "lib"), { recursive: true });
		writeFileSync(join(tree, "main.mjs"), "export const answer = 42;\n");
		writeFileSync(join(tree, "lib", "util.mjs"), "export const twice = (n) => 2 * n;\n");

		const { code, output } = await runCaptured(["boot", "dir", root, tree]);
		expect(code).toBe(0);
		// The bundled cache_dir.py names the directory by 32 hexadecimal digits of the tree's hash.
		expect(output).toMatch(/^.+\/k-[0-9a-f]{32}\n$/);
		const dir = output.trimEnd();
		expect(dir.startsWith(`${root}/k-`)).toBe(true);
		expect(existsSync(root)).toBe(false);
		expect(cacheDirSync(root, [tree])).toBe(dir);
		expect(await cacheDir(root, [tree])).toBe(dir);

		// Code that changed gets another directory.
		writeFileSync(join(tree, "main.mjs"), "export const answer = 43;\n");
		expect(cacheDirSync(root, [tree])).not.toBe(dir);
		await expect(cacheDir(root, [join(tempDir, "missing")])).rejects.toThrow("cache_dir.py ended with status 1");
		expect(() => cacheDirSync(root, [join(tempDir, "missing")])).toThrow("cache_dir.py ended with status 1");
	});

	it.skipIf(!hasPython)("passes the exit code and the message of a tool through", async () => {
		// cache_dir.py wants a root and a tree: it says so itself and ends with its own exit code.
		const { code, output } = await runCaptured(["boot", "dir", "only-a-root"]);
		expect(code).toBe(2);
		expect(output).toBe("usage: cache_dir.py ROOT TREE [TREE ...]\n");
		expect(complained).toBe("");
	});

	it("prints the usage for help and for no command", async () => {
		expect(await runSharingCommand(["help"])).toBe(0);
		expect(await runSharingCommand([])).toBe(0);
		expect(await runSharingCommand(["--help"])).toBe(0);

		expect(printed).toContain("usage: pi sharing <command>");
		expect(printed).toContain("req-cache");
		expect(complained).toBe("");
	});

	it("exits 2 for a command that does not exist", async () => {
		expect(await runSharingCommand(["frobnicate", "now"])).toBe(2);
		expect(await runSharingCommand(["boot"])).toBe(2);
		expect(await runSharingCommand(["boot", "tree"])).toBe(2);

		expect(complained).toContain('unknown command "frobnicate now"');
		expect(complained).toContain("usage: pi sharing <command>");
		expect(printed).toBe("");
	});

	it("exits 127 when the interpreter of a tool is not there", async () => {
		vi.stubEnv("PI_SHARING_PYTHON", join(tempDir, "no-such-python"));
		expect(await runSharingCommand(["meter", "snapshot"])).toBe(127);

		expect(complained).toContain("was not found");
		expect(complained).toContain("PI_SHARING_PYTHON");
	});
});
