import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearExtensionCache,
	disableExtensionTranspileCache,
	extensionTranspileCacheOption,
	loadExtensions,
	loadExtensionsCached,
} from "../src/core/extensions/loader.ts";

// The bundled modules are not what this test is about, and they pull in the whole workspace (generated model data included).
vi.mock("../src/core/extensions/virtual-modules.ts", () => ({ VIRTUAL_MODULES: {} }));

// The counting extension below writes here at module scope, so the counts show how often jiti evaluated it.
type ModuleCounts = { loads?: number; factories?: number };

function moduleCounts(): ModuleCounts | undefined {
	return (globalThis as typeof globalThis & { __transpileCacheModuleCounts?: ModuleCounts })
		.__transpileCacheModuleCounts;
}

// RS1 (shared-host start stall) and RS5-A item 3. A shared host runs many seats in one process and an extension may re-point
// process.env.TMPDIR per seat. jiti's default transpile cache (os.tmpdir()/jiti) then landed in an arbitrary seat's scratch root, and
// that seat's scratch cleanup scanned all of /proc at every settle. No cache directory of a host whose seats run as one OS user can be
// trusted, so the host turns the disk cache OFF. The module state is process-wide and sticky: the default case runs first.
describe("extension transpile cache", () => {
	let tempDir: string;
	let firstTmp: string;
	let seatTmp: string;
	let extension: string;
	let counting: string;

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
		counting = path.join(tempDir, "counting.ts");
		fs.writeFileSync(
			counting,
			`const counts = (globalThis.__transpileCacheModuleCounts ??= {});
counts.loads = (counts.loads ?? 0) + 1;
export default function () { counts.factories = (counts.factories ?? 0) + 1; }
`,
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		clearExtensionCache();
		delete (globalThis as typeof globalThis & { __transpileCacheModuleCounts?: ModuleCounts })
			.__transpileCacheModuleCounts;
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
		// Standalone keeps the same-cwd reuse: one evaluation, one factory run per load.
		await loadExtensionsCached([counting], tempDir);
		await loadExtensionsCached([counting], tempDir);
		expect(moduleCounts()).toEqual({ loads: 1, factories: 2 });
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

	// pedro/pi#64. Two hosted sessions in one working directory started their extension counters at 1,2,1: the same-cwd
	// factory cache handed the second session the module the first one had evaluated, module state included. Once the host
	// has turned the cache off, a cached load must evaluate the module again. Standalone reuse is covered by
	// test/suite/regressions/extension-factory-cache.test.ts.
	it("evaluates the module again for same-cwd cached loads once the host has turned the cache off", async () => {
		disableExtensionTranspileCache();

		const first = await loadExtensionsCached([counting], tempDir);
		const second = await loadExtensionsCached([counting], tempDir);

		expect(first.errors).toEqual([]);
		expect(second.errors).toEqual([]);
		expect(moduleCounts()).toEqual({ loads: 2, factories: 2 });
	});
});
