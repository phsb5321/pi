import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extensionTranspileCacheOption } from "../src/core/extensions/loader.ts";

vi.mock("../src/core/extensions/virtual-modules.ts", () => ({ VIRTUAL_MODULES: {} }));

describe("PI_JITI_CACHE_DIR opt-in", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-jiti-optin-"));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("uses jiti default when PI_JITI_CACHE_DIR is unset or empty", () => {
		vi.stubEnv("PI_JITI_CACHE_DIR", "");
		expect(extensionTranspileCacheOption()).toEqual({});
	});

	it("returns fsCache: dir when PI_JITI_CACHE_DIR is set, independent of TMPDIR", () => {
		const cacheDir = path.join(dir, "shared-jiti");
		const tmpA = path.join(dir, "tmp-a");
		const tmpB = path.join(dir, "tmp-b");
		fs.mkdirSync(tmpA);
		fs.mkdirSync(tmpB);
		vi.stubEnv("PI_JITI_CACHE_DIR", cacheDir);
		vi.stubEnv("TMPDIR", tmpA);
		expect(extensionTranspileCacheOption()).toEqual({ fsCache: cacheDir });
		vi.stubEnv("TMPDIR", tmpB);
		expect(extensionTranspileCacheOption()).toEqual({ fsCache: cacheDir });
	});
});
