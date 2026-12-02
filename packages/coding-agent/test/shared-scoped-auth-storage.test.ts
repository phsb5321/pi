import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import type { ScopedConfigValueOptions } from "../src/core/resolve-config-value.ts";

const root = mkdtempSync(join(tmpdir(), "pi-scoped-auth-"));
const shell = realpathSync("/bin/sh");
function scope(name: string, env: Record<string, string> = {}): ScopedConfigValueOptions {
	const cwd = join(root, name);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "marker"), `${name}\n`);
	return { cwd, env, shell: { shell, args: ["-c"] } };
}
const command = { type: "api_key" as const, key: "!IFS= read -r value < marker; printf '%s' \"$value\"" };
describe("seat-scoped AuthStorage", () => {
	it("resolves the same command independently in two seat directories", async () => {
		const a = AuthStorage.inMemoryScoped({ fixture: command }, scope("alpha"));
		const b = AuthStorage.inMemoryScoped({ fixture: command }, scope("beta"));
		expect(await Promise.all([a.read("fixture"), b.read("fixture")])).toEqual([
			{ type: "api_key", key: "alpha" },
			{ type: "api_key", key: "beta" },
		]);
	});
	it("preserves credential env precedence without falling back to the host environment", async () => {
		vi.stubEnv("PI_FIXTURE_AMBIENT", "must-not-leak");
		const a = AuthStorage.inMemoryScoped(
			{
				fixture: { type: "api_key", key: "$PI_FIXTURE_VALUE", env: { PI_FIXTURE_VALUE: "credential" } },
				absent: { type: "api_key", key: "$PI_FIXTURE_AMBIENT" },
			},
			scope("env", { PI_FIXTURE_VALUE: "seat" }),
		);
		try {
			expect(await a.read("fixture")).toMatchObject({ key: "credential" });
			expect(await a.read("absent")).toMatchObject({ key: undefined });
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("copies the scope instead of retaining a caller-owned mutable environment", async () => {
		const env = { PI_FIXTURE_KEY: "original" };
		const a = AuthStorage.inMemoryScoped(
			{ fixture: { type: "api_key", key: "$PI_FIXTURE_KEY" } },
			scope("copy", env),
		);
		env.PI_FIXTURE_KEY = "changed";
		expect(await a.read("fixture")).toMatchObject({ key: "original" });
	});
	it("invalidates only the owning provider's command cache on credential save", async () => {
		const sa = scope("rotate-a"),
			sb = scope("rotate-b");
		const a = AuthStorage.inMemoryScoped({ fixture: command, other: command }, sa);
		const b = AuthStorage.inMemoryScoped({ fixture: command }, sb);
		expect(await a.read("fixture")).toMatchObject({ key: "rotate-a" });
		expect(await a.read("other")).toMatchObject({ key: "rotate-a" });
		expect(await b.read("fixture")).toMatchObject({ key: "rotate-b" });
		writeFileSync(join(sa.cwd, "marker"), "new-a\n");
		writeFileSync(join(sb.cwd, "marker"), "new-b\n");
		await a.modify("fixture", async () => command);
		expect(await a.read("fixture")).toMatchObject({ key: "new-a" });
		expect(await a.read("other")).toMatchObject({ key: "rotate-a" });
		expect(await b.read("fixture")).toMatchObject({ key: "rotate-b" });
	});
	it("resolves separate seat scopes on the same fixture file without changing its bytes", async () => {
		const path = join(root, "shared-fixture-auth.json");
		writeFileSync(path, JSON.stringify({ fixture: command }));
		const bytes = readFileSync(path);
		const a = AuthStorage.createScoped(path, scope("file-a"));
		const b = AuthStorage.createScoped(path, scope("file-b"));
		expect(await Promise.all([a.read("fixture"), b.read("fixture")])).toEqual([
			{ type: "api_key", key: "file-a" },
			{ type: "api_key", key: "file-b" },
		]);
		expect(readFileSync(path)).toEqual(bytes);
	});
	it("passes scoped stored credentials through separate actual ModelRuntime instances", async () => {
		const runtimeFor = async (name: string) => {
			const auth = AuthStorage.inMemoryScoped({ fixture: command }, scope(name));
			const runtime = await ModelRuntime.create({
				credentials: auth,
				modelsPath: null,
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			runtime.registerProvider("fixture", {
				baseUrl: "http://127.0.0.1:9",
				api: "openai-completions",
				models: [
					{
						id: "local",
						name: "Local",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1024,
						maxTokens: 128,
					},
				],
			});
			return runtime;
		};
		const [a, b] = await Promise.all([runtimeFor("model-a"), runtimeFor("model-b")]);
		expect((await a.getAuth("fixture"))?.auth.apiKey).toBe("model-a");
		expect((await b.getAuth("fixture"))?.auth.apiKey).toBe("model-b");
	});
});
