import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearExtensionCache,
	extensionTranspileCacheOption,
	loadExtensions,
	setExtensionTranspileCacheDir,
} from "../src/core/extensions/loader.ts";

// The bundled modules are not what this test is about, and they pull in the whole workspace (generated model data included).
vi.mock("../src/core/extensions/virtual-modules.ts", () => ({ VIRTUAL_MODULES: {} }));

// RS1 (shared-host start stall) and RS4 items 6 to 8. A shared host runs many seats in one process and an extension may
// re-point process.env.TMPDIR per seat. jiti's default transpile cache (os.tmpdir()/jiti) then landed in an arbitrary seat's
// scratch root, and that seat's scratch cleanup scanned all of /proc at every settle. A host now names a private directory
// (validated; the cache is OFF if it cannot be validated) and the environment's disable switches keep working.
describe("extension transpile cache directory", () => {
	let tempDir: string;
	let hostDir: string;
	let seatTmp: string;
	let extension: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-transpile-cache-"));
		hostDir = path.join(tempDir, "host-owned");
		seatTmp = path.join(tempDir, "seat-tmp");
		fs.mkdirSync(hostDir, { mode: 0o700 });
		fs.mkdirSync(seatTmp);
		extension = path.join(tempDir, "ext.ts");
		fs.writeFileSync(
			extension,
			'export default function (pi: any) { pi.registerCommand("x", { handler: async () => {} }); }\n',
		);
		vi.stubEnv("TMPDIR", path.join(tempDir, "first-tmp"));
		fs.mkdirSync(path.join(tempDir, "first-tmp"));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		clearExtensionCache();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	const load = async () => {
		clearExtensionCache();
		const result = await loadExtensions([extension], tempDir);
		expect(result.errors).toEqual([]);
	};

	it("uses the host's directory, whatever TMPDIR becomes afterwards", async () => {
		const cache = path.join(hostDir, "jiti");
		expect(setExtensionTranspileCacheDir(cache)).toEqual({ dir: cache });
		expect(fs.statSync(cache).mode & 0o777).toBe(0o700);
		await load();
		vi.stubEnv("TMPDIR", seatTmp); // what a shared host's per-seat scratch runtime does when the next seat starts
		await load();
		expect(fs.readdirSync(seatTmp)).toEqual([]);
		expect(fs.readdirSync(path.join(tempDir, "first-tmp"))).toEqual([]);
		expect(fs.readdirSync(cache).length).toBeGreaterThan(0);
	});

	it("turns the cache OFF when the directory cannot be validated (symlink, wrong mode)", async () => {
		const real = path.join(hostDir, "real");
		fs.mkdirSync(real, { mode: 0o700 });
		const link = path.join(hostDir, "link");
		fs.symlinkSync(real, link);
		expect(setExtensionTranspileCacheDir(link)).toEqual({
			disabled: expect.stringContaining("not a plain directory"),
		});
		expect(extensionTranspileCacheOption()).toEqual({ fsCache: false });
		const open = path.join(hostDir, "open");
		fs.mkdirSync(open);
		fs.chmodSync(open, 0o755);
		expect(setExtensionTranspileCacheDir(open)).toEqual({ disabled: expect.stringContaining("not mode 0700") });
		await load();
		vi.stubEnv("TMPDIR", seatTmp);
		await load();
		expect([fs.readdirSync(seatTmp), fs.readdirSync(open), fs.readdirSync(real)]).toEqual([[], [], []]);
	});

	it.each([
		["JITI_FS_CACHE", "0"],
		["JITI_FS_CACHE", "false"],
		["JITI_CACHE", "0"],
		["JITI_CACHE", "false"],
	])(
		"keeps the cache off when the environment disables it (%s=%s), even with a validated directory",
		async (name, value) => {
			const cache = path.join(hostDir, "jiti");
			expect(setExtensionTranspileCacheDir(cache)).toEqual({ dir: cache });
			vi.stubEnv(name, value);
			expect(extensionTranspileCacheOption()).toEqual({ fsCache: false });
			await load();
			expect(fs.readdirSync(cache)).toEqual([]);
		},
	);

	it("an enabling value keeps the validated directory on", () => {
		const cache = path.join(hostDir, "jiti");
		setExtensionTranspileCacheDir(cache);
		vi.stubEnv("JITI_FS_CACHE", "1");
		expect(extensionTranspileCacheOption()).toEqual({ fsCache: cache });
	});
});
