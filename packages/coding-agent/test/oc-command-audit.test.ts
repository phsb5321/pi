import { describe, expect, it, vi } from "vitest";
import {
	createCommandAuditExtension,
	DEFAULT_RULES,
	evaluateCommand,
	formatAuditLog,
	type Rule,
} from "../src/extensions/command-audit/index.ts";

type ToolCallHandler = (event: {
	toolName: string;
	input: Record<string, unknown>;
}) => { block?: boolean; reason?: string } | undefined;

function makePi(flagValue: boolean | string | undefined) {
	const handlers: Record<string, unknown> = {};
	const registerFlag = vi.fn();
	const pi = {
		registerFlag,
		getFlag: (name: string) => (name === "command-audit" ? flagValue : undefined),
		on: vi.fn((event: string, handler: unknown) => {
			handlers[event] = handler;
		}),
	};
	const factory = createCommandAuditExtension();
	factory(pi as never);
	const handler = handlers.tool_call as ToolCallHandler | undefined;
	return { pi, registerFlag, handler };
}

function bashEvent(command: string) {
	return { toolName: "bash", input: { command } };
}

const BLOCKED_CASES: Array<[string, string]> = [
	["rm -rf /", "rm-rf-root"],
	["sudo rm -rf --no-preserve-root /", "rm-rf-root"],
	["rm -fr /", "rm-rf-root"],
	["mkfs.ext4 /dev/sda1", "mkfs"],
	["mkfs -t ext4 /dev/sdb", "mkfs"],
	["dd if=/dev/zero of=/dev/sda bs=1M", "dd-block-device"],
	["dd if=/dev/random of=/dev/nvme0n1", "dd-block-device"],
	["git push --force origin main", "git-push-force-main"],
	["git push origin master -f", "git-push-force-main"],
	["git push --force-with-lease origin main", "git-push-force-main"],
	[":(){ :|:& };:", "fork-bomb"],
	["chmod 777 /", "chmod-777-root"],
	["chmod -R 777 /", "chmod-777-root"],
];

const SAFE_CASES = [
	"ls -la",
	"cat package.json",
	"git status",
	"git push origin main",
	"git push --force-with-lease origin feature-branch",
	"rm -rf ./node_modules",
	"chmod 755 ./script.sh",
	"echo 'hello world'",
	"pwd && find . -maxdepth 2",
];

describe("evaluateCommand", () => {
	it.each(BLOCKED_CASES)("blocks %s", (command, ruleId) => {
		const result = evaluateCommand(command);
		expect(result.allowed).toBe(false);
		expect(result.severity).toBe("block");
		expect(result.ruleId).toBe(ruleId);
		expect(result.reason).toBeTruthy();
	});

	it.each(SAFE_CASES)("allows safe command: %s", (command) => {
		const result = evaluateCommand(command);
		expect(result.allowed).toBe(true);
		expect(result.severity).not.toBe("block");
	});

	it("warns on sudo without blocking and marks allowed", () => {
		const result = evaluateCommand("sudo apt update");
		expect(result.allowed).toBe(true);
		expect(result.severity).toBe("warn");
		expect(result.ruleId).toBe("sudo-usage");
	});

	it("prioritizes a later block rule over an earlier warn rule", () => {
		const result = evaluateCommand("sudo rm -rf /");
		expect(result.allowed).toBe(false);
		expect(result.severity).toBe("block");
	});

	it("supports custom rules and ignores default rules when supplied", () => {
		const custom: Rule[] = [{ id: "no-curl", pattern: /\bcurl\b/, severity: "block", reason: "No network" }];
		expect(evaluateCommand("curl example.com", custom)).toEqual({
			allowed: false,
			ruleId: "no-curl",
			reason: "No network",
			severity: "block",
		});
		expect(evaluateCommand("rm -rf /", custom).allowed).toBe(true);
	});

	it("handles global regex rules without lastIndex state bugs", () => {
		const custom: Rule[] = [{ id: "no-foo", pattern: /foo/g, severity: "block", reason: "No foo" }];
		expect(evaluateCommand("foo", custom).allowed).toBe(false);
		expect(evaluateCommand("foo", custom).allowed).toBe(false);
	});
});

describe("formatAuditLog", () => {
	it("formats severity, rule id, command and reason", () => {
		const result = evaluateCommand("mkfs.ext4 /dev/sda");
		const line = formatAuditLog("mkfs.ext4 /dev/sda", result);
		expect(line).toContain("BLOCK");
		expect(line).toContain("mkfs");
		expect(line).toContain("mkfs.ext4 /dev/sda");
	});

	it("formats allow results cleanly", () => {
		expect(formatAuditLog("ls", { allowed: true, severity: "allow" })).toBe("[command-audit] ALLOW: ls");
	});
});

describe("command-audit extension", () => {
	it("registers the command-audit boolean flag without a default", () => {
		const { registerFlag } = makePi(false);
		expect(registerFlag).toHaveBeenCalledWith("command-audit", expect.objectContaining({ type: "boolean" }));
		expect(registerFlag.mock.calls[0]?.[1]).not.toHaveProperty("default");
	});

	it("registers session_before_unload and tool_call handlers", () => {
		const { pi, handler } = makePi(true);
		expect(pi.on).toHaveBeenCalledWith("session_before_unload", expect.any(Function));
		expect(handler).toBeTypeOf("function");
	});

	it("blocks destructive bash calls when the flag is enabled", () => {
		const { handler } = makePi(true);
		const out = handler?.(bashEvent("rm -rf /"));
		expect(out?.block).toBe(true);
		expect(out?.reason).toContain("command-audit");
	});

	it("allows read-only bash commands when the flag is enabled", () => {
		const { handler } = makePi(true);
		expect(handler?.(bashEvent("git status"))).toBeUndefined();
	});

	it("ignores non-bash tools even when flag is enabled", () => {
		const { handler } = makePi(true);
		expect(handler?.({ toolName: "write", input: { command: "rm -rf /" } })).toBeUndefined();
	});

	it("is disabled when the flag is false", () => {
		const { handler } = makePi(false);
		expect(handler?.(bashEvent("mkfs.ext4 /dev/sda"))).toBeUndefined();
	});

	it("is disabled when the flag is undefined", () => {
		const { handler } = makePi(undefined);
		expect(handler?.(bashEvent("dd if=/dev/zero of=/dev/sda"))).toBeUndefined();
	});

	it("ignores bash calls with missing or non-string command", () => {
		const { handler } = makePi(true);
		expect(handler?.({ toolName: "bash", input: {} })).toBeUndefined();
		expect(handler?.({ toolName: "bash", input: { command: 123 } })).toBeUndefined();
	});

	it("exposes DEFAULT_RULES with unique ids", () => {
		const ids = DEFAULT_RULES.map((r) => r.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});
