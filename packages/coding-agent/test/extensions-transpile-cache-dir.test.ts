import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearExtensionCache, loadExtensions } from "../src/core/extensions/loader.ts";

// The bundled modules are not what this test is about, and they pull in the whole workspace (generated model data included).
vi.mock("../src/core/extensions/virtual-modules.ts", () => ({ VIRTUAL_MODULES: {} }));

// RS1 (shared-host start stall): a shared host runs many seats in one process and an extension may re-point
// process.env.TMPDIR per seat. jiti's transpile cache (os.tmpdir()/jiti) then landed in an arbitrary seat's scratch
// root, and that seat's scratch cleanup scanned all of /proc at every settle.
describe("extension transpile cache directory", () => {
	let tempDir: string;
	let firstTmp: string;
	let secondTmp: string;
	let savedTmpdir: string | undefined;

	beforeEach(() => {
		savedTmpdir = process.env.TMPDIR;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-transpile-cache-"));
		firstTmp = path.join(tempDir, "first-tmp");
		secondTmp = path.join(tempDir, "second-tmp");
		fs.mkdirSync(firstTmp);
		fs.mkdirSync(secondTmp);
	});

	afterEach(() => {
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
		clearExtensionCache();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps the cache out of a TMPDIR that changes after the first load", async () => {
		const extension = path.join(tempDir, "ext.ts");
		fs.writeFileSync(
			extension,
			'export default function (pi) { pi.registerCommand("x", { handler: async () => {} }); }\n',
		);

		process.env.TMPDIR = firstTmp;
		const first = await loadExtensions([extension], tempDir);
		expect(first.errors).toEqual([]);

		// What a shared host's per-seat scratch runtime does when the next seat starts.
		process.env.TMPDIR = secondTmp;
		clearExtensionCache();
		const second = await loadExtensions([extension], tempDir);
		expect(second.errors).toEqual([]);

		expect(fs.readdirSync(secondTmp)).toEqual([]);
	});
});
