import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearExtensionCache,
	disableExtensionTranspileCache,
	extensionTranspileCacheOption,
	loadExtensions,
} from "../src/core/extensions/loader.ts";

// The bundled modules are not what this test is about, and they pull in the whole workspace (generated model data included).
vi.mock("../src/core/extensions/virtual-modules.ts", () => ({ VIRTUAL_MODULES: {} }));

// RS1 (shared-host start stall) and RS5-A item 3. A shared host runs many seats in one process and an extension may re-point
// process.env.TMPDIR per seat. jiti's default transpile cache (os.tmpdir()/jiti) then landed in an arbitrary seat's scratch root, and
// that seat's scratch cleanup scanned all of /proc at every settle. No cache directory of a host whose seats run as one OS user can be
// trusted, so the host turns the disk cache OFF. The module state is process-wide and sticky: the default case runs first.
describe("extension transpile cache", () => {
	let tempDir: string;
	let firstTmp: string;
	let seatTmp: string;
	let extension: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-transpile-cache-"));
		firstTmp = path.join(tempDir, "first-tmp");
		seatTmp = path.join(tempDir, "seat-tmp");
		fs.mkdirSync(firstTmp);
		fs.mkdirSync(seatTmp);
		extension = path.join(tempDir, "ext.ts");
		fs.writeFileSync(
			extension,
			'export default function (pi: any) { pi.registerCommand("x", { handler: async () => {} }); }\n',
		);
		vi.stubEnv("TMPDIR", firstTmp);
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

	it("leaves jiti's default alone until a host turns the cache off (a standalone Pi, control)", async () => {
		expect(extensionTranspileCacheOption()).toEqual({});
		await load();
		expect(fs.readdirSync(firstTmp)).toEqual(["jiti"]); // jiti's own default, in the current TMPDIR
	});

	it("writes no cache anywhere once the host has turned it off, whatever TMPDIR becomes", async () => {
		disableExtensionTranspileCache();
		expect(extensionTranspileCacheOption()).toEqual({ fsCache: false });
		await load();
		vi.stubEnv("TMPDIR", seatTmp); // what a shared host's per-seat scratch runtime does when the next seat starts
		await load();
		expect(fs.readdirSync(firstTmp)).toEqual([]);
		expect(fs.readdirSync(seatTmp)).toEqual([]);
	});

	it("stays off when the environment tries to turn it on", async () => {
		disableExtensionTranspileCache();
		vi.stubEnv("JITI_FS_CACHE", "1");
		vi.stubEnv("JITI_CACHE", "true");
		expect(extensionTranspileCacheOption()).toEqual({ fsCache: false });
		await load();
		expect(fs.readdirSync(firstTmp)).toEqual([]);
	});
});
