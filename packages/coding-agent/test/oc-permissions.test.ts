/**
 * Tests for wildcard matching, ruleset evaluation, config normalization, and the permissions extension
 * end-to-end through Pi's agent loop (`createHarness`).
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createPermissionsExtension, normalizeRulesConfig, type Rule } from "../src/extensions/permissions/index.ts";
import { combineEffects, evaluate, hasDeny } from "../src/extensions/permissions/policy.ts";
import { isUniversalPattern, wildcardMatch } from "../src/extensions/permissions/wildcard.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
});

function fakeTool(name: string, ran: string[]): AgentTool {
	return {
		name,
		label: name,
		description: `fake ${name}`,
		parameters: Type.Object({
			command: Type.Optional(Type.String()),
			path: Type.Optional(Type.String()),
		}),
		execute: async (_id, input: unknown) => {
			const params = input as { command?: string; path?: string };
			const detail = params.command ?? params.path ?? "";
			ran.push(`${name}:${detail}`);
			return { content: [{ type: "text", text: `ran ${name} ${detail}` }], details: undefined };
		},
	};
}

describe("wildcardMatch", () => {
	it("matches * and ? wildcards", () => {
		expect(wildcardMatch("git status --short", "git status *", true)).toBe(true);
		expect(wildcardMatch("cat", "c?t", true)).toBe(true);
		expect(wildcardMatch("cart", "c?t", true)).toBe(false);
	});

	it("trailing ' *' also matches the bare command", () => {
		expect(wildcardMatch("git status", "git status *", true)).toBe(true);
		expect(wildcardMatch("git status --short", "git status *", true)).toBe(true);
		expect(wildcardMatch("git statusx", "git status *", true)).toBe(false);
	});

	it("escapes regex-special characters", () => {
		expect(wildcardMatch("git checkout -b foo.bar", "git checkout -b foo.bar *", true)).toBe(true);
		expect(wildcardMatch("git checkout -b fooXbar", "git checkout -b foo.bar *", true)).toBe(false);
		expect(wildcardMatch("a+b", "a+b", true)).toBe(true);
		expect(wildcardMatch("aaab", "a+b", true)).toBe(false);
	});

	it("supports ** glob segments", () => {
		expect(wildcardMatch("/work/project/src/a.ts", "/work/project/**", true)).toBe(true);
		expect(wildcardMatch("/etc/passwd", "/work/project/**", true)).toBe(false);
	});

	it("normalizes backslashes to forward slashes in input and pattern", () => {
		expect(wildcardMatch("C:\\Users\\pedro\\file.txt", "C:/Users/pedro/*.txt", true)).toBe(true);
		expect(wildcardMatch("src/a/b.ts", "src\\a\\*.ts", true)).toBe(true);
	});

	it("respects case sensitivity flag", () => {
		expect(wildcardMatch("Git Status", "git status *", true)).toBe(true);
		expect(wildcardMatch("Git Status", "git status *", false)).toBe(false);
	});

	it("isUniversalPattern recognizes *, **, and * *", () => {
		expect(isUniversalPattern("*")).toBe(true);
		expect(isUniversalPattern("**")).toBe(true);
		expect(isUniversalPattern("* *")).toBe(true);
		expect(isUniversalPattern("/src/*")).toBe(false);
	});
});

describe("evaluate (last-matching-rule-wins)", () => {
	const rules: Rule[] = [
		{ action: "bash", pattern: "*", effect: "ask" },
		{ action: "bash", pattern: "git status *", effect: "allow" },
		{ action: "bash", pattern: "rm -rf *", effect: "deny" },
	];

	it("evaluates specific rules with default ask for unmatched resources", () => {
		expect(evaluate(rules, "bash", "ls -la").effect).toBe("ask");
		expect(evaluate(rules, "bash", "git status").effect).toBe("allow");
		expect(evaluate(rules, "bash", "git status --short").effect).toBe("allow");
		expect(evaluate(rules, "bash", "rm -rf /").effect).toBe("deny");
	});

	it("uses last matching rule in the array (later rulesets override earlier ones)", () => {
		const overridden: Rule[] = [...rules, { action: "bash", pattern: "rm -rf /tmp/*", effect: "allow" }];
		expect(evaluate(overridden, "bash", "rm -rf /tmp/scratch").effect).toBe("allow");
		expect(evaluate(overridden, "bash", "rm -rf /").effect).toBe("deny");
	});

	it("later broad rule overrides earlier narrow rule", () => {
		const broadLast: Rule[] = [...rules, { action: "bash", pattern: "*", effect: "deny" }];
		expect(evaluate(broadLast, "bash", "git status").effect).toBe("deny");
	});

	it("defaults to ask when no rule matches", () => {
		expect(evaluate([], "read", "/etc/passwd")).toEqual({ effect: "ask" });
	});

	it("supports wildcard action names in rules (e.g. '*')", () => {
		const wildcardRules: Rule[] = [{ action: "*", pattern: "*", effect: "deny" }];
		expect(evaluate(wildcardRules, "read", "x").effect).toBe("deny");
		expect(evaluate(wildcardRules, "bash", "ls").effect).toBe("deny");
	});

	it("combines effects using deny > ask > allow lattice", () => {
		expect(combineEffects(["allow", "ask", "deny"])).toBe("deny");
		expect(combineEffects(["allow", "ask"])).toBe("ask");
		expect(combineEffects(["allow", "allow"])).toBe("allow");
	});

	it("matches path aliases and case-insensitive resource options", () => {
		const readRules: Rule[] = [{ action: "read", pattern: "SRC/*.ts", effect: "allow" }];
		expect(
			evaluate(readRules, "read", "/work/src/a.ts", { aliases: ["src/a.ts"], caseInsensitive: true }).effect,
		).toBe("allow");
	});

	it("explicitActions in OpenCode (artifact_publish/handoff) reject wildcard action allows", () => {
		const rulesExplicit: Rule[] = [{ action: "*", pattern: "*", effect: "allow" }];
		expect(evaluate(rulesExplicit, "artifact_publish", "doc").effect).toBe("ask");
		expect(evaluate(rulesExplicit, "handoff", "doc").effect).toBe("ask");
		expect(evaluate(rulesExplicit, "bash", "ls").effect).toBe("allow");
	});

	it("requireExplicitAllow rejects wildcard action and universal pattern allows", () => {
		const rulesExternal: Rule[] = [{ action: "external_directory", pattern: "*", effect: "allow" }];
		expect(evaluate(rulesExternal, "external_directory", "/etc/passwd", { requireExplicitAllow: true }).effect).toBe(
			"ask",
		);
		expect(
			evaluate(
				[{ action: "external_directory", pattern: "/tmp/*", effect: "allow" }],
				"external_directory",
				"/tmp/a",
				{ requireExplicitAllow: true },
			).effect,
		).toBe("allow");
	});

	it("hasDeny detects deny reachability unless a later universal rule overrides it", () => {
		expect(hasDeny(rules, "bash")).toBe(true);
		expect(hasDeny(rules, "read")).toBe(false);
		expect(hasDeny([...rules, { action: "bash", pattern: "*", effect: "allow" }], "bash")).toBe(false);
	});
});

describe("normalizeRulesConfig", () => {
	it("parses OpenCode nested { permissions: { bash: { ... } } } in insertion order", () => {
		const result = normalizeRulesConfig({
			permissions: { bash: { "*": "ask", "git status *": "allow", "rm -rf *": "deny" } },
		});
		expect(result).toEqual([
			{ action: "bash", pattern: "*", effect: "ask" },
			{ action: "bash", pattern: "git status *", effect: "allow" },
			{ action: "bash", pattern: "rm -rf *", effect: "deny" },
		]);
	});

	it("parses flat { bash: { ... }, read: 'deny' } maps and OpenCode 'permission' key", () => {
		const flat = normalizeRulesConfig({ bash: { "ls *": "allow" }, read: "deny" });
		expect(flat).toEqual([
			{ action: "bash", pattern: "ls *", effect: "allow" },
			{ action: "read", pattern: "*", effect: "deny" },
		]);
		expect(normalizeRulesConfig({ permission: { bash: { "*": "allow" } } })).toEqual([
			{ action: "bash", pattern: "*", effect: "allow" },
		]);
	});

	it("parses arrays of Rule objects and OpenCode wire objects", () => {
		expect(normalizeRulesConfig([{ action: "bash", pattern: "ls", effect: "allow" }])).toEqual([
			{ action: "bash", pattern: "ls", effect: "allow" },
		]);
		expect(normalizeRulesConfig([{ permission: "bash", resource: "ls", action: "allow" }])).toEqual([
			{ action: "bash", pattern: "ls", effect: "allow" },
		]);
	});

	it("ignores malformed entries and returns [] for null/garbage", () => {
		expect(normalizeRulesConfig(null)).toEqual([]);
		expect(normalizeRulesConfig(42)).toEqual([]);
		expect(normalizeRulesConfig({ bash: { ls: "bogus" } })).toEqual([]);
	});
});

describe("permissions extension end-to-end via createHarness", () => {
	async function runBashScenario(opts: {
		rules: Rule[];
		commands: string[];
		confirm?: (title: string, message: string) => Promise<boolean>;
		rememberApproved?: boolean;
		headless?: boolean;
	}) {
		const ran: string[] = [];
		const bashTool = fakeTool("bash", ran);
		const harness = await createHarness({
			tools: [bashTool],
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rules: opts.rules,
						rulesFile: null,
						projectRulesFile: null,
						headless: opts.headless,
						rememberApproved: opts.rememberApproved,
						confirm: opts.confirm,
					}),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			...opts.commands.map((command) =>
				fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		return { harness, ran, lastResult: () => getToolResult(harness, "bash") };
	}

	it("is a complete no-op when effective ruleset is empty", async () => {
		const { ran, lastResult } = await runBashScenario({ rules: [], commands: ["rm -rf /"] });
		expect(ran).toEqual(["bash:rm -rf /"]);
		expect(lastResult().isError).toBe(false);
	});

	it("denies rm -rf * and never executes the bash tool", async () => {
		const { ran, lastResult } = await runBashScenario({
			rules: [
				{ action: "bash", pattern: "*", effect: "allow" },
				{ action: "bash", pattern: "rm -rf *", effect: "deny" },
			],
			commands: ["rm -rf /"],
		});
		expect(ran).toEqual([]);
		expect(lastResult().isError).toBe(true);
		expect(JSON.stringify(lastResult().content)).toContain("Permission denied");
	});

	it("allows git status by rule while blocking a denied command in a separate turn", async () => {
		const { ran } = await runBashScenario({
			rules: [
				{ action: "bash", pattern: "git status *", effect: "allow" },
				{ action: "bash", pattern: "rm -rf *", effect: "deny" },
			],
			commands: ["git status", "rm -rf /tmp/victim"],
		});
		expect(ran).toEqual(["bash:git status"]);
	});

	it("blocks compound bypass 'git status && rm -rf /tmp/victim' even when git status * is allowed", async () => {
		const { ran, lastResult } = await runBashScenario({
			rules: [
				{ action: "bash", pattern: "git status *", effect: "allow" },
				{ action: "bash", pattern: "rm -rf *", effect: "deny" },
			],
			commands: ["git status && rm -rf /tmp/victim"],
		});
		expect(ran).toEqual([]);
		expect(lastResult().isError).toBe(true);
	});

	it("blocks compound command where second subcommand asks (not explicitly allowed) in headless mode", async () => {
		const { ran, lastResult } = await runBashScenario({
			rules: [{ action: "bash", pattern: "git status *", effect: "allow" }],
			commands: ["git status && curl example.com"],
			headless: true,
		});
		expect(ran).toEqual([]);
		expect(lastResult().isError).toBe(true);
		expect(JSON.stringify(lastResult().content)).toContain("non-interactive");
	});

	it("fails closed on opaque $(...) command when a bash deny rule exists", async () => {
		const { ran, lastResult } = await runBashScenario({
			rules: [
				{ action: "bash", pattern: "*", effect: "allow" },
				{ action: "bash", pattern: "rm -rf *", effect: "deny" },
			],
			commands: ["cat $(rm -rf /tmp/victim)"],
		});
		expect(ran).toEqual([]);
		expect(lastResult().isError).toBe(true);
		expect(JSON.stringify(lastResult().content)).toContain("cannot be checked against it");
	});

	it("fails closed on eval and unbalanced quotes when a bash deny rule exists", async () => {
		for (const command of ["eval 'rm -rf /'", "echo 'unclosed"]) {
			const { ran, lastResult } = await runBashScenario({
				rules: [{ action: "bash", pattern: "rm *", effect: "deny" }],
				commands: [command],
			});
			expect(ran).toEqual([]);
			expect(lastResult().isError).toBe(true);
		}
	});

	it("blocks 'ask' in headless mode by default, and allows only with headlessAskEffect='allow'", async () => {
		const blocked = await runBashScenario({
			rules: [{ action: "bash", pattern: "*", effect: "ask" }],
			commands: ["echo hi"],
			headless: true,
		});
		expect(blocked.ran).toEqual([]);
		expect(blocked.lastResult().isError).toBe(true);

		const allowedByOpt = await createHarness({
			tools: [fakeTool("bash", [])],
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rules: [{ action: "bash", pattern: "*", effect: "ask" }],
						rulesFile: null,
						projectRulesFile: null,
						headless: true,
						headlessAskEffect: "allow",
					}),
				},
			],
		});
		harnesses.push(allowedByOpt);
		allowedByOpt.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await allowedByOpt.session.prompt("go");
		expect(allowedByOpt.session.messages.some((m) => m.role === "toolResult" && !m.isError)).toBe(true);
	});

	it("UI confirm via options.confirm returning true allows once without saving by default", async () => {
		const titles: string[] = [];
		const confirm = async (title: string) => {
			titles.push(title);
			return true;
		};
		const { ran } = await runBashScenario({
			rules: [{ action: "bash", pattern: "git *", effect: "ask" }],
			commands: ["git status", "git status"],
			confirm,
		});
		expect(ran).toEqual(["bash:git status", "bash:git status"]);
		expect(titles).toHaveLength(2);
	});

	it("rememberApproved=true saves 'git status *' in session rules after one approval", async () => {
		const titles: string[] = [];
		const confirm = async (title: string) => {
			titles.push(title);
			return true;
		};
		const { ran } = await runBashScenario({
			rules: [{ action: "bash", pattern: "git *", effect: "ask" }],
			commands: ["git status --short", "git status", "git push"],
			confirm,
			rememberApproved: true,
		});
		// First prompt saves "git status *" which also matches the second bare "git status" call; git push asks again.
		expect(ran).toEqual(["bash:git status --short", "bash:git status", "bash:git push"]);
		expect(titles).toHaveLength(2);
	});

	it("UI confirm returning false blocks with Permission denied by user", async () => {
		const { ran, lastResult } = await runBashScenario({
			rules: [{ action: "bash", pattern: "git *", effect: "ask" }],
			commands: ["git push"],
			confirm: async () => false,
		});
		expect(ran).toEqual([]);
		expect(lastResult().isError).toBe(true);
		expect(JSON.stringify(lastResult().content)).toContain("Permission denied by user");
	});

	it("uses ctx.ui.confirm when ctx.hasUI is true and options.confirm is omitted", async () => {
		const ran: string[] = [];
		let confirmCalls = 0;
		const harness = await createHarness({
			tools: [fakeTool("bash", ran)],
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rules: [{ action: "bash", pattern: "echo *", effect: "ask" }],
						rulesFile: null,
						projectRulesFile: null,
					}),
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			mode: "rpc",
			uiContext: createTestUiContext({
				confirm: async () => {
					confirmCalls++;
					return true;
				},
			}),
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(confirmCalls).toBe(1);
		expect(ran).toEqual(["bash:echo hi"]);
	});

	it("file rules load from user and project permissions.json with project overriding user", async () => {
		const userDir = harnessTempDir();
		const projectDir = harnessTempDir();
		const userFile = join(userDir, "permissions.json");
		writeFileSync(userFile, JSON.stringify({ permissions: { bash: { "echo *": "deny", "ls *": "allow" } } }));
		const projectFile = join(projectDir, "permissions.json");
		writeFileSync(projectFile, JSON.stringify({ permissions: { bash: { "echo *": "allow" } } }));

		const ran: string[] = [];
		const harness = await createHarness({
			tools: [fakeTool("bash", ran)],
			cwd: projectDir,
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rulesFile: userFile,
						projectRulesFile: projectFile,
					}),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "ls src" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(ran).toEqual(["bash:echo hi", "bash:ls src"]);
	});

	it("read outside cwd is blocked by external_directory deny; read inside cwd allowed", async () => {
		const ran: string[] = [];
		const cwd = harnessTempDir();
		const harness = await createHarness({
			tools: [fakeTool("read", ran)],
			cwd,
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rules: [
							{ action: "read", pattern: "*", effect: "allow" },
							{ action: "external_directory", pattern: "*", effect: "deny" },
						],
						rulesFile: null,
						projectRulesFile: null,
					}),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: join(cwd, "inside.txt") }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: "../outside.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: "/etc/passwd" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(ran).toEqual([`read:${join(cwd, "inside.txt")}`]);
	});

	it("edit maps to action 'edit' and write rules also apply to write tool", async () => {
		const ran: string[] = [];
		const cwd = harnessTempDir();
		const harness = await createHarness({
			tools: [fakeTool("edit", ran), fakeTool("write", ran)],
			initialActiveToolNames: ["edit", "write"],
			cwd,
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rules: [
							{ action: "edit", pattern: "*", effect: "allow" },
							{ action: "edit", pattern: "*.md", effect: "deny" },
							{ action: "write", pattern: "*.txt", effect: "deny" },
						],
						rulesFile: null,
						projectRulesFile: null,
					}),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("edit", { path: "README.md" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("edit", { path: "src/index.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(ran).toEqual([`edit:src/index.ts`]);
	});

	it("explicitExternalDirectoryAllow=true rejects a bare '*': 'allow' rule for external paths", async () => {
		const ran: string[] = [];
		const cwd = harnessTempDir();
		const harness = await createHarness({
			tools: [fakeTool("read", ran)],
			cwd,
			extensionFactories: [
				{
					factory: createPermissionsExtension({
						rules: [{ action: "*", pattern: "*", effect: "allow" }],
						explicitExternalDirectoryAllow: true,
						rulesFile: null,
						projectRulesFile: null,
						headless: true,
					}),
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "/etc/passwd" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("read", { path: join(cwd, "a.txt") }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(ran).toEqual([`read:${join(cwd, "a.txt")}`]);
	});

	it("cd into external directory in bash triggers external_directory deny", async () => {
		const { ran, lastResult } = await runBashScenario({
			rules: [
				{ action: "bash", pattern: "*", effect: "allow" },
				{ action: "external_directory", pattern: "*", effect: "deny" },
			],
			commands: ["cd /etc && ls"],
		});
		expect(ran).toEqual([]);
		expect(lastResult().isError).toBe(true);
	});
});

const createdTempDirs: string[] = [];
function harnessTempDir(): string {
	const dir = join(tmpdir(), `oc-perm-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(dir, { recursive: true });
	createdTempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of createdTempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});
