import { describe, expect, it, vi } from "vitest";
import {
	type DoctorCheck,
	detectProjectStack,
	evaluateEnvironment,
	summarizeDoctor,
} from "../src/extensions/env-doctor/detect.ts";
import { createEnvDoctorExtension, type EnvDoctorDeps, runEnvDoctor } from "../src/extensions/env-doctor/index.ts";

function makeFsDeps(files: Record<string, string>, installed: string[] = []): EnvDoctorDeps {
	return {
		exists: (p) => Object.keys(files).some((name) => p.endsWith(name)),
		readFile: (p) => {
			const entry = Object.entries(files).find(([name]) => p.endsWith(name));
			return entry ? entry[1] : "";
		},
		exec: async (cmd) => {
			if (!installed.includes(cmd)) throw new Error(`not found: ${cmd}`);
			return { code: 0, stdout: `${cmd} 1.2.3` };
		},
	};
}

function mockPi(flagValue?: boolean) {
	const tools: Record<string, any> = {};
	const commands: Record<string, any> = {};
	const flags: Record<string, any> = {};
	const handlers: Record<string, any> = {};
	const pi = {
		registerFlag: vi.fn((name: string, opts: any) => {
			flags[name] = opts;
		}),
		getFlag: vi.fn(() => flagValue),
		registerTool: vi.fn((tool: any) => {
			tools[tool.name] = tool;
		}),
		registerCommand: vi.fn((name: string, opts: any) => {
			commands[name] = opts;
		}),
		on: vi.fn((event: string, handler: any) => {
			handlers[event] = handler;
		}),
		getCwd: vi.fn(() => "/project"),
	};
	return { pi, tools, commands, flags, handlers };
}

function allAvailable(stack: string[]): Record<string, boolean> {
	const avail: Record<string, boolean> = {};
	for (const check of evaluateEnvironment(stack, {}, {})) {
		avail[check.name] = true;
	}
	return avail;
}

describe("detectProjectStack", () => {
	it("returns empty stack for empty project", () => {
		expect(detectProjectStack([], {})).toEqual([]);
	});

	it("detects node with npm fallback when package.json has no lockfile", () => {
		expect(detectProjectStack(["package.json"], {})).toEqual(["node", "npm"]);
	});

	it("detects npm from package-lock.json", () => {
		const stack = detectProjectStack(["package.json", "package-lock.json"], {});
		expect(stack).toEqual(["node", "npm"]);
	});

	it("detects pnpm from pnpm-lock.yaml", () => {
		expect(detectProjectStack(["package.json", "pnpm-lock.yaml"], {})).toEqual(["node", "pnpm"]);
	});

	it("detects yarn from yarn.lock", () => {
		expect(detectProjectStack(["package.json", "yarn.lock"], {})).toEqual(["node", "yarn"]);
	});

	it("detects bun from bun.lockb and bun.lock", () => {
		expect(detectProjectStack(["package.json", "bun.lockb"], {})).toContain("bun");
		expect(detectProjectStack(["package.json", "bun.lock"], {})).toContain("bun");
	});

	it("reads packageManager field from package.json manifest content", () => {
		const manifest = JSON.stringify({ name: "demo", packageManager: "pnpm@9.1.0" });
		expect(detectProjectStack(["package.json"], { "package.json": manifest })).toEqual(["node", "pnpm"]);
	});

	it("handles invalid package.json JSON gracefully", () => {
		expect(detectProjectStack(["package.json"], { "package.json": "{not json" })).toEqual(["node", "npm"]);
	});

	it("matches manifests keyed by nested paths", () => {
		expect(detectProjectStack([], { "sub/package.json": '{"packageManager":"yarn@4.0.0"}' })).toEqual([
			"node",
			"yarn",
		]);
	});

	it("detects rust from Cargo.toml", () => {
		expect(detectProjectStack(["Cargo.toml"], {})).toEqual(["rust"]);
	});

	it("detects go from go.mod", () => {
		expect(detectProjectStack(["go.mod"], {})).toEqual(["go"]);
	});

	it("detects python from pyproject.toml or requirements.txt", () => {
		expect(detectProjectStack(["pyproject.toml"], {})).toEqual(["python"]);
		expect(detectProjectStack(["requirements.txt"], {})).toEqual(["python"]);
	});

	it("detects nix from flake.nix or shell.nix", () => {
		expect(detectProjectStack(["flake.nix"], {})).toEqual(["nix"]);
		expect(detectProjectStack(["shell.nix"], {})).toEqual(["nix"]);
	});

	it("detects multiple stacks and deduplicates results", () => {
		const stack = detectProjectStack(["package.json", "Cargo.toml", "Cargo.toml", "go.mod"], {});
		expect(stack).toEqual(["node", "npm", "rust", "go"]);
	});
});

describe("evaluateEnvironment", () => {
	it("passes commands that are available and includes versions", () => {
		const checks = evaluateEnvironment(["node"], { node: true }, { node: "v22.0.0" });
		expect(checks).toHaveLength(1);
		expect(checks[0]).toMatchObject({ name: "node", ok: true });
		expect(checks[0].detail).toContain("v22.0.0");
		expect(checks[0].hint).toBe("");
	});

	it("fails missing commands with an install hint", () => {
		const checks = evaluateEnvironment(["rust"], {}, {});
		expect(checks.map((c) => c.name)).toEqual(["cargo", "rustc"]);
		for (const check of checks) {
			expect(check.ok).toBe(false);
			expect(check.hint.length).toBeGreaterThan(0);
		}
	});

	it("requires node plus package manager for pnpm stack", () => {
		const checks = evaluateEnvironment(["node", "pnpm"], { node: true, pnpm: false }, {});
		expect(checks.map((c) => [c.name, c.ok])).toEqual([
			["node", true],
			["pnpm", false],
		]);
	});

	it("returns empty checks for an unknown or empty stack", () => {
		expect(evaluateEnvironment([], {}, {})).toEqual([]);
	});
});

describe("summarizeDoctor", () => {
	const checks: DoctorCheck[] = [
		{ name: "node", ok: true, detail: "node is available", hint: "" },
		{ name: "cargo", ok: false, detail: "cargo is missing", hint: "Install rustup" },
	];

	it("summarizes passing and failing checks with hint lines", () => {
		const summary = summarizeDoctor(checks);
		expect(summary).toMatchObject({ ok: false, total: 2, passed: 1, failed: 1 });
		expect(summary.text).toContain("node");
		expect(summary.text).toContain("Hint: Install rustup");
	});

	it("reports ok when every check passes", () => {
		expect(summarizeDoctor([checks[0]])).toMatchObject({ ok: true, failed: 0, passed: 1 });
	});
});

describe("runEnvDoctor with injected dependencies", () => {
	it("runs completely offline and aggregates stack and checks", async () => {
		const deps = makeFsDeps({ "package.json": '{"packageManager":"pnpm@9.0.0"}' }, ["node", "pnpm"]);
		const report = await runEnvDoctor("/virtual", deps);
		expect(report.stack).toEqual(["node", "pnpm"]);
		expect(report.summary.ok).toBe(true);
	});

	it("reports missing tools when exec fails", async () => {
		const deps = makeFsDeps({ "Cargo.toml": "[package]\nname='x'" }, []);
		const report = await runEnvDoctor("/virtual", deps);
		expect(report.summary.ok).toBe(false);
		expect(report.summary.failed).toBe(2);
	});

	it("handles non-zero exit codes from version probes as unavailable", async () => {
		const deps: EnvDoctorDeps = {
			exists: (p) => p.endsWith("go.mod"),
			readFile: () => "module x",
			exec: async () => ({ code: 1, stdout: "" }),
		};
		const report = await runEnvDoctor("/virtual", deps);
		expect(report.checks[0].ok).toBe(false);
	});
});

describe("env-doctor extension registration and opt-in", () => {
	it("registers env-doctor flag, command, inactive tool, and unload hook", () => {
		const { pi, tools, commands, flags, handlers } = mockPi();
		createEnvDoctorExtension()(pi as any);
		expect(flags["env-doctor"]).toEqual({ type: "boolean", description: expect.any(String) });
		expect(commands["env-doctor"]).toBeDefined();
		expect(tools.check_project_env).toBeDefined();
		expect(tools.check_project_env.defaultActive).toBe(false);
		expect(handlers.session_before_unload).toBeDefined();
		expect(handlers.session_before_unload()).toBeUndefined();
	});

	it("executes check_project_env tool using injected deps", async () => {
		const { pi, tools } = mockPi();
		createEnvDoctorExtension({
			cwd: "/virtual",
			deps: makeFsDeps({ "package.json": "{}" }, ["node", "npm"]),
		})(pi as any);
		const result = await tools.check_project_env.execute("call-1", {});
		expect(result.content[0].text).toContain("Environment OK");
		expect(result.details.ok).toBe(true);
	});

	it("runs /env-doctor command and notifies UI", async () => {
		const { pi, commands } = mockPi();
		createEnvDoctorExtension({
			cwd: "/virtual",
			deps: makeFsDeps({ "Cargo.toml": "" }, []),
		})(pi as any);
		const notify = vi.fn();
		await commands["env-doctor"].handler("", { cwd: "/virtual", ui: { notify } });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("cargo"), "warning");
	});

	it("registers cleanly with minimal mock without .on", () => {
		const { pi } = mockPi();
		const minimal = { ...pi, on: undefined };
		expect(() => createEnvDoctorExtension()(minimal as any)).not.toThrow();
	});

	it("evaluateEnvironment returns ok checks for allAvailable helper fixture", () => {
		const stack = ["node", "npm"];
		const checks = evaluateEnvironment(stack, allAvailable(stack), {});
		expect(summarizeDoctor(checks).ok).toBe(true);
	});
});
