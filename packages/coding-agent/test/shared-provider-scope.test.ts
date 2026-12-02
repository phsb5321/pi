import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { type CreateModelRuntimeOptions, ModelRuntime } from "../src/core/model-runtime.ts";

const root = mkdtempSync(join(tmpdir(), "pi-provider-scope-"));
const provider = "scope-fixture";
function scoped(name: string, env: Record<string, string>) {
	const cwd = join(root, name);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "marker"), `${name}-command\n`);
	return { cwd, env, shell: { shell: realpathSync("/bin/sh"), args: ["-c"] } };
}
async function make(name: string, key: string, headers: Record<string, string> = {}, env: Record<string, string> = {}) {
	const scope = scoped(name, env);
	const options = {
		credentials: AuthStorage.inMemoryScoped({}, scope),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
		configScope: scope,
	} as CreateModelRuntimeOptions;
	const runtime = await ModelRuntime.create(options);
	runtime.registerProvider(provider, {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:9",
		apiKey: key,
		headers,
		models: [
			{
				id: "fixture",
				name: "Fixture",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1024,
				maxTokens: 128,
				headers: { "x-model-seat": "$PI_SCOPE_TEST" },
			},
		],
	});
	return { runtime, scope };
}
describe("shared provider configuration scope", () => {
	it("keeps the configured key and provider/model headers in each explicit seat environment", async () => {
		vi.stubEnv("PI_SCOPE_TEST", "ambient-wrong");
		try {
			const a = await make("A", "$PI_SCOPE_TEST", { "x-seat": "$PI_SCOPE_TEST" }, { PI_SCOPE_TEST: "A" });
			const b = await make("B", "$PI_SCOPE_TEST", { "x-seat": "$PI_SCOPE_TEST" }, { PI_SCOPE_TEST: "B" });
			a.scope.env.PI_SCOPE_TEST = "mutated";
			const m1 = a.runtime.getModel(provider, "fixture")!;
			const m2 = b.runtime.getModel(provider, "fixture")!;
			const [x, y] = await Promise.all([a.runtime.getAuth(m1), b.runtime.getAuth(m2)]);
			expect(x?.auth).toMatchObject({ apiKey: "A", headers: { "x-seat": "A", "x-model-seat": "A" } });
			expect(y?.auth).toMatchObject({ apiKey: "B", headers: { "x-seat": "B", "x-model-seat": "B" } });
			expect(a.runtime.getCompatibilityRequestConfig(m1).headers).toMatchObject({
				"x-seat": "A",
				"x-model-seat": "A",
			});
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("resolves command-valued provider configuration in the seat directory", async () => {
		const cmd = "!IFS= read -r value < marker; printf '%s' \"$value\"";
		const a = await make("command-a", cmd, { "x-command": cmd });
		const b = await make("command-b", cmd, { "x-command": cmd });
		const [x, y] = await Promise.all([a.runtime.getAuth(provider), b.runtime.getAuth(provider)]);
		expect(x?.auth).toMatchObject({ apiKey: "command-a-command", headers: { "x-command": "command-a-command" } });
		expect(y?.auth).toMatchObject({ apiKey: "command-b-command", headers: { "x-command": "command-b-command" } });
	});
	it("never imports an absent scoped variable from ambient process state", async () => {
		vi.stubEnv("PI_SCOPE_TEST", "ambient-secret");
		try {
			const a = await make("missing", "literal", { "x-seat": "$PI_SCOPE_TEST" });
			await expect(a.runtime.getAuth(provider)).rejects.toThrow("scoped configuration");
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("blocks ambient builtin API-key discovery without altering legacy runtime behavior", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "fixture-ambient");
		try {
			const scope = scoped("builtin", {});
			const legacy = await ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsPath: null,
				refreshOnCreate: false,
				allowModelNetwork: false,
			});
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemoryScoped({}, scope),
				modelsPath: null,
				configScope: scope,
				refreshOnCreate: false,
				allowModelNetwork: false,
			} as CreateModelRuntimeOptions);
			expect((await legacy.getAuth("anthropic"))?.auth.apiKey).toBe("fixture-ambient");
			expect(await runtime.getAuth("anthropic")).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});
	it("requires explicit storage rather than opening host default credentials", async () => {
		await expect(
			ModelRuntime.create({
				configScope: scoped("bad-path", {}),
				modelsPath: null,
				refreshOnCreate: false,
				allowModelNetwork: false,
			} as CreateModelRuntimeOptions),
		).rejects.toThrow("explicit credential and model storage");
	});
});
