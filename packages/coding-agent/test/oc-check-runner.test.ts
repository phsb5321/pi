/** Tests for check-runner extension using only injected mock exec (no shell spawns). */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionToolContext,
	RegisteredCommand,
	ToolDefinition,
} from "../src/core/extensions/types.ts";
import defaultExtension, {
	type CheckRunnerOptions,
	createCheckRunnerExtension,
	detectCheckCommand,
	formatCheckResult,
	truncateTail,
} from "../src/extensions/check-runner/index.ts";

interface MockExecCall {
	command: string;
	cwd: string;
	timeoutMs: number;
}

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "oc-check-runner-"));
}

function makeMockExec(reply?: Partial<{ stdout: string; stderr: string; code: number; timedOut: boolean }>) {
	const calls: MockExecCall[] = [];
	const exec: NonNullable<CheckRunnerOptions["exec"]> = async (command, opts) => {
		calls.push({ command, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
		return { stdout: "ok\n", code: 0, ...reply };
	};
	return { calls, exec };
}

function setup(options: CheckRunnerOptions = {}, files: Record<string, string> = {}) {
	const cwd = makeTempDir();
	for (const [name, body] of Object.entries(files)) {
		const full = join(cwd, name);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, body);
	}
	let tool: ToolDefinition<any> | undefined;
	let command: Omit<RegisteredCommand, "name" | "sourceInfo"> | undefined;
	const pi = {
		registerTool(def: ToolDefinition<any>) {
			tool = def;
		},
		registerCommand(_name: string, def: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			command = def;
		},
	} as unknown as ExtensionAPI;
	createCheckRunnerExtension(options)(pi);
	const notifications: Array<{ message: string; level?: string }> = [];
	const ctx = {
		cwd,
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
	} as unknown as ExtensionToolContext & ExtensionCommandContext;
	return {
		cwd,
		ctx,
		notifications,
		getTool: () => {
			if (!tool) throw new Error("run_checks tool not registered");
			return tool;
		},
		getCommand: () => {
			if (!command) throw new Error("run-checks command not registered");
			return command;
		},
		execTool: (params: { command?: string; timeoutSeconds?: number }) => {
			if (!tool) throw new Error("run_checks tool not registered");
			return tool.execute("call-1", params, undefined, undefined, ctx);
		},
		runCommand: (args: string) => {
			if (!command) throw new Error("run-checks command not registered");
			return command.handler(args, ctx);
		},
	};
}

const dirs: string[] = [];
function trackedSetup(...args: Parameters<typeof setup>) {
	const env = setup(...args);
	dirs.push(env.cwd);
	return env;
}

afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("detectCheckCommand", () => {
	it("prefers scripts.check over scripts.test and other markers", () => {
		const cmd = detectCheckCommand({ scripts: { check: "tsc", test: "vitest" } }, () => true);
		expect(cmd).toBe("npm run check");
	});
	it("uses pnpm check for pnpm packageManager", () => {
		expect(detectCheckCommand({ scripts: { check: "tsc" }, packageManager: "pnpm@9.0.0" })).toBe("pnpm check");
	});
	it("uses bun run check and yarn check for bun/yarn packageManager", () => {
		expect(detectCheckCommand({ scripts: { check: "x" }, packageManager: "bun@1.1.0" })).toBe("bun run check");
		expect(detectCheckCommand({ scripts: { check: "x" }, packageManager: "yarn@4.0.0" })).toBe("yarn check");
	});
	it("falls back to npm test, manager test for test script", () => {
		expect(detectCheckCommand({ scripts: { test: "vitest" } })).toBe("npm test");
		expect(detectCheckCommand({ scripts: { test: "vitest" }, packageManager: "pnpm@8" })).toBe("pnpm test");
	});
	it("detects pyproject.toml before Cargo.toml and go.mod", () => {
		const hasFile = (f: string) => ["pyproject.toml", "Cargo.toml", "go.mod"].includes(f);
		expect(detectCheckCommand(undefined, hasFile)).toBe("python -m pytest -q");
	});
	it("detects Cargo.toml then go.mod then undefined", () => {
		expect(detectCheckCommand({}, (f) => f === "Cargo.toml")).toBe("cargo test");
		expect(detectCheckCommand({}, (f) => f === "go.mod")).toBe("go test ./...");
		expect(detectCheckCommand({}, () => false)).toBeUndefined();
	});
	it("ignores blank script values", () => {
		expect(detectCheckCommand({ scripts: { check: "  ", test: "" } }, () => false)).toBeUndefined();
	});
});

describe("truncateTail", () => {
	it("keeps short text unchanged and slices long text to the tail", () => {
		expect(truncateTail("abc", 10)).toBe("abc");
		const out = truncateTail("0123456789abcdefghij", 8);
		expect(out.length).toBeLessThanOrEqual(8);
		expect(out.endsWith("abcdefghij".slice(-8))).toBe(true);
	});
	it("respects default 12000 maxChars and maxChars <= 0", () => {
		const out = truncateTail("x".repeat(13000));
		expect(out.length).toBeLessThanOrEqual(12000);
		expect(out).toContain("truncated 1000 chars");
		expect(truncateTail("hello", 0)).toBe("");
	});
});

describe("formatCheckResult", () => {
	const base = {
		command: "npm test",
		exitCode: 0,
		signal: null,
		stdout: "pass",
		stderr: "",
		durationMs: 12,
		timedOut: false,
	};
	it("marks exit code 0 as ok and includes output", () => {
		const r = formatCheckResult(base);
		expect(r.ok).toBe(true);
		expect(r.text).toContain("npm test");
		expect(r.text).toContain("pass");
	});
	it("marks non-zero exit, signal, or timeout as failure", () => {
		expect(formatCheckResult({ ...base, exitCode: 2 }).ok).toBe(false);
		expect(formatCheckResult({ ...base, exitCode: null, signal: "SIGTERM" }).ok).toBe(false);
		expect(formatCheckResult({ ...base, timedOut: true }).ok).toBe(false);
	});
	it("truncates huge stdout/stderr tails", () => {
		const r = formatCheckResult({ ...base, stdout: "a".repeat(15000), stderr: "b".repeat(15000) });
		expect(r.text.length).toBeLessThan(25000);
	});
});

describe("run_checks tool", () => {
	it("registers defaultActive: false and exposes default export", () => {
		const { getTool } = trackedSetup();
		expect(getTool().name).toBe("run_checks");
		expect(getTool().defaultActive).toBe(false);
		expect(typeof defaultExtension).toBe("function");
	});
	it("uses explicit command with default timeout 120s", async () => {
		const m = makeMockExec();
		const { execTool } = trackedSetup({ exec: m.exec });
		const res = await execTool({ command: "npm run lint" });
		expect(m.calls[0]).toMatchObject({ command: "npm run lint", timeoutMs: 120000 });
		expect(res.isError).toBeUndefined();
		expect(res.content[0]).toMatchObject({ type: "text" });
	});
	it("auto-detects command from package.json relative to ctx.cwd", async () => {
		const m = makeMockExec();
		const pkg = JSON.stringify({ scripts: { check: "biome check" }, packageManager: "pnpm@9" });
		const { execTool, cwd } = trackedSetup({ exec: m.exec }, { "package.json": pkg });
		await execTool({});
		expect(m.calls[0]).toEqual({ command: "pnpm check", cwd, timeoutMs: 120000 });
	});
	it("auto-detects pyproject.toml when package.json is absent", async () => {
		const m = makeMockExec();
		const { execTool } = trackedSetup({ exec: m.exec }, { "pyproject.toml": "[project]\nname='x'\n" });
		await execTool({});
		expect(m.calls[0]?.command).toBe("python -m pytest -q");
	});
	it("clamps timeoutSeconds into [5, 600]", async () => {
		const m = makeMockExec();
		const { execTool } = trackedSetup({ exec: m.exec });
		await execTool({ command: "x", timeoutSeconds: 1 });
		await execTool({ command: "x", timeoutSeconds: 9999 });
		expect(m.calls.map((c) => c.timeoutMs)).toEqual([5000, 600000]);
	});
	it("returns isError true and does not exec when no command can be found", async () => {
		const m = makeMockExec();
		const { execTool } = trackedSetup({ exec: m.exec });
		const res = await execTool({});
		expect(res.isError).toBe(true);
		expect(m.calls).toHaveLength(0);
	});
	it("returns isError true and failure text on non-zero exit", async () => {
		const m = makeMockExec({ code: 3, stderr: "boom failed" });
		const { execTool } = trackedSetup({ exec: m.exec });
		const res = await execTool({ command: "npm test" });
		expect(res.isError).toBe(true);
		expect(JSON.stringify(res.content)).toContain("boom failed");
	});
	it("marks timeout results as failed even with exit code 0", async () => {
		const m = makeMockExec({ timedOut: true });
		const { execTool } = trackedSetup({ exec: m.exec });
		const res = await execTool({ command: "sleep 10", timeoutSeconds: 5 });
		expect(res.isError).toBe(true);
		expect(JSON.stringify(res.content)).toContain("timed out");
	});
});

describe("/run-checks command", () => {
	it("notifies info on passing command args", async () => {
		const m = makeMockExec();
		const { runCommand, notifications } = trackedSetup({ exec: m.exec });
		await runCommand("  cargo test ");
		expect(m.calls[0]?.command).toBe("cargo test");
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.level).toBe("info");
	});
	it("notifies warning on failing command and uses detection without args", async () => {
		const m = makeMockExec({ code: 1 });
		const { runCommand, notifications } = trackedSetup({ exec: m.exec }, { "go.mod": "module x\n" });
		await runCommand("");
		expect(m.calls[0]?.command).toBe("go test ./...");
		expect(notifications[0]?.level).toBe("warning");
	});
	it("warns without exec when no command is available", async () => {
		const m = makeMockExec();
		const { runCommand, notifications } = trackedSetup({ exec: m.exec });
		await runCommand("");
		expect(m.calls).toHaveLength(0);
		expect(notifications[0]?.level).toBe("warning");
	});
});
