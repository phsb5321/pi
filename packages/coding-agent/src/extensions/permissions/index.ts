/**
 * Fine-grained permission rules for Pi, ported from OpenCode's permission engine.
 *
 * This extension is a NO-OP until rules exist (via `options.rules`, `<agentDir>/permissions.json`,
 * or `<cwd>/.pi/permissions.json`). Once rules exist:
 * - `bash` commands are decomposed with OpenCode's portable shell scanner into subcommand resources;
 *   EVERY subcommand must pass `bash` (or configured `shell`) rules (`deny > ask > allow` lattice).
 * - Commands the scanner cannot verify (`$(...)`, backticks, `eval`/`source`, unbalanced quotes or
 *   heredocs) fail closed when any `bash` `deny` rule applies (OpenCode `UnverifiableError`).
 * - File tools map to `read` (`read`, `grep`, `find`, `ls`) or `edit` (`edit`, `write`, `patch`; `write`
 *   rules also apply to `write` when configured) on `input.path` with absolute/relative aliases.
 * - Paths escaping `cwd` are checked against `external_directory` when rules for that action exist.
 * - Precedence is last-matching-rule-wins: defaults -> user file -> project file -> `options.rules` ->
 *   in-memory session rules (added on "always" approval when `rememberApproved` is true).
 * - `"ask"` prompts via `ctx.ui.confirm` (or `options.confirm`); in non-interactive sessions (or when
 *   `headless: true`) `"ask"` blocks unless `headlessAskEffect: "allow"` is explicitly set.
 */

import { homedir } from "node:os";
import path from "node:path";
import { getAgentDir } from "../../config.ts";
import type { ExtensionContext, ExtensionFactory, ToolCallEvent } from "../../core/extensions/types.ts";
import { loadRulesFile, mergeRuleSources, normalizeRulesConfig } from "./config.ts";
import { combineEffects, evaluate, hasDeny, type Rule } from "./policy.ts";
import { resolveShellPath, type ScanShellOptions, scanShell } from "./shell.ts";
import { isUniversalPattern, wildcardMatch } from "./wildcard.ts";

export {
	mergeRuleSources,
	loadRulesFile,
	normalizeRulesConfig,
	evaluate,
	hasDeny,
	combineEffects,
	wildcardMatch,
	isUniversalPattern,
	scanShell,
	resolveShellPath,
};
export type { EvaluateOptions, PermissionEffect, Rule } from "./policy.ts";
export type { ShellScanResult } from "./shell.ts";

export interface PermissionsExtensionOptions {
	/** Programmatic rules (highest file-independent precedence; after user and project files). */
	rules?: Rule[];
	/** Lowest-precedence rules, before user and project config files. */
	defaultRules?: Rule[];
	/** User rules file path. `null` disables. Default: `<agentDir>/permissions.json`. */
	rulesFile?: string | null;
	/** Project rules file path. `null` disables. Default: `<cwd>/.pi/permissions.json`. */
	projectRulesFile?: string | null;
	/** Override agent dir used for default `rulesFile` resolution. */
	agentDir?: string;
	/** Override base cwd for resolving paths (defaults to tool-call `ctx.cwd`). */
	cwd?: string;
	/** Home dir used to expand `~` (defaults to `os.homedir()`). */
	home?: string;
	/** Bash permission action name. Default: `"bash"` (falls back to `"shell"` if only `shell` rules exist). */
	bashAction?: string;
	/** Map Pi tool names to permission action names, overriding defaults. */
	toolActions?: Record<string, string>;
	/** Add an in-memory session allow rule (`save` prefix) when a user approves an `ask` prompt. Default: false. */
	rememberApproved?: boolean;
	/** Force non-interactive handling even when `ctx.hasUI` is true (useful for tests). Default: false. */
	headless?: boolean;
	/** Effect of an unanswered `ask` in non-interactive mode: `"block"` (default) or `"allow"`. */
	headlessAskEffect?: "block" | "allow";
	/** Treat external_directory allows as requiring a non-universal, exact-action rule. Default: false. */
	explicitExternalDirectoryAllow?: boolean;
	/** Custom confirmation function (overrides `ctx.ui.confirm`). */
	confirm?: (title: string, message: string) => Promise<boolean>;
}

interface PendingCheck {
	action: string;
	resource: string;
	aliases?: string[];
	save?: string;
	caseInsensitive?: boolean;
	requireExplicitAllow?: boolean;
}

function hasActionRules(rules: readonly Rule[], action: string): boolean {
	return rules.some((rule) => wildcardMatch(action, rule.action, false));
}

function expandHome(p: string, home: string): string {
	if (p === "~") return home;
	if (p.startsWith("~/")) return path.join(home, p.slice(2));
	return p;
}

function pathAliases(rawPath: string, cwd: string, home: string): { absolute: string; aliases: string[] } {
	const expanded = expandHome(rawPath, home);
	const absolute = path.resolve(cwd, expanded);
	const relative = path.relative(cwd, absolute) || ".";
	return { absolute, aliases: [relative] };
}

function isOutsideDirectory(absolute: string, cwd: string): boolean {
	const rel = path.relative(cwd, absolute);
	return rel === "" ? false : rel.startsWith("..") || path.isAbsolute(rel);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function extractInputPath(input: unknown): string | undefined {
	if (!isRecord(input)) return undefined;
	return typeof input.path === "string" && input.path.length > 0 ? input.path : undefined;
}

function extractCommand(input: unknown): string {
	if (isRecord(input) && typeof input.command === "string") return input.command;
	return "";
}

function resolveActionForTool(toolName: string, rules: readonly Rule[], options: PermissionsExtensionOptions): string {
	if (options.toolActions?.[toolName]) return options.toolActions[toolName];
	switch (toolName) {
		case "bash":
		case "powershell": {
			if (options.bashAction) return options.bashAction;
			return !hasActionRules(rules, "bash") && hasActionRules(rules, "shell") ? "shell" : "bash";
		}
		case "read":
		case "grep":
		case "find":
		case "ls":
			return "read";
		case "edit":
		case "write":
		case "patch":
			return "edit";
		default:
			return toolName;
	}
}

function buildShellChecks(
	command: string,
	cwd: string,
	home: string,
	rules: readonly Rule[],
	shellAction: string,
	options: PermissionsExtensionOptions,
): { checks: PendingCheck[]; opaqueReason?: string } {
	const scanOptions: ScanShellOptions = { cwd, home, dialect: shellAction === "powershell" ? "posix" : "bash" };
	const scanned = scanShell(command, scanOptions);
	const externalChecks = (dirs: string[]): PendingCheck[] => {
		if (!hasActionRules(rules, "external_directory") && !options.explicitExternalDirectoryAllow) return [];
		const checks: PendingCheck[] = [];
		for (const dir of dirs) {
			const resolved = resolveShellPath(dir, cwd, home);
			if (resolved && isOutsideDirectory(resolved, cwd)) {
				checks.push({
					action: "external_directory",
					resource: resolved,
					aliases: [dir],
					save: `${resolved}*`,
					requireExplicitAllow: options.explicitExternalDirectoryAllow === true,
				});
			}
		}
		return checks;
	};

	if (scanned.kind === "opaque") {
		if (hasDeny(rules, shellAction)) return { checks: [], opaqueReason: scanned.reason };
		// Unanalyzed command: it may reach any directory, and approval is never saved as a pattern.
		const external: PendingCheck[] = hasActionRules(rules, "external_directory")
			? [{ action: "external_directory", resource: "*", save: undefined, requireExplicitAllow: true }]
			: [];
		return {
			checks: [...external, { action: shellAction, resource: command, save: undefined }],
			opaqueReason: scanned.reason,
		};
	}

	const checks: PendingCheck[] = externalChecks(scanned.directories);
	const actionChecks = scanned.commands.length > 0 ? scanned.commands : [{ resource: command, save: "" }];
	for (const item of actionChecks) {
		checks.push({ action: shellAction, resource: item.resource, save: item.save || undefined });
	}
	return { checks };
}

function buildToolChecks(
	event: ToolCallEvent,
	rules: readonly Rule[],
	cwd: string,
	home: string,
	options: PermissionsExtensionOptions,
): { checks: PendingCheck[]; opaqueReason?: string } {
	const shellAction = resolveActionForTool("bash", rules, options);
	if (event.toolName === "bash" || event.toolName === "powershell") {
		if (event.toolName === "powershell" && options.bashAction !== "bash") {
			const action = resolveActionForTool("powershell", rules, options);
			const result = buildShellChecks(extractCommand(event.input), cwd, home, rules, action, options);
			return result;
		}
		return buildShellChecks(extractCommand(event.input), cwd, home, rules, shellAction, options);
	}

	const rawPath = extractInputPath(event.input);
	const action = resolveActionForTool(event.toolName, rules, options);
	if (!rawPath) {
		// Tools without a path (e.g. bare `ls`) are still subject to action-level rules for their tool name.
		if (
			hasActionRules(rules, action) &&
			event.toolName !== "grep" &&
			event.toolName !== "find" &&
			event.toolName !== "ls"
		) {
			return { checks: [{ action, resource: "*", save: `${action} *` }] };
		}
		return { checks: [] };
	}

	const { absolute, aliases } = pathAliases(rawPath, cwd, home);
	const checks: PendingCheck[] = [];
	if (
		isOutsideDirectory(absolute, cwd) &&
		(hasActionRules(rules, "external_directory") || options.explicitExternalDirectoryAllow)
	) {
		checks.push({
			action: "external_directory",
			resource: absolute,
			aliases: [rawPath],
			save: `${absolute}`,
			requireExplicitAllow: options.explicitExternalDirectoryAllow === true,
		});
	}

	// `grep`, `find`, and `ls` map to `read` only if read rules exist; otherwise their own tool action.
	let effectiveAction = action;
	if (
		(event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls") &&
		!hasActionRules(rules, "read")
	) {
		effectiveAction = event.toolName;
	}
	const toolActions: string[] = [effectiveAction];
	if ((event.toolName === "write" || event.toolName === "patch") && hasActionRules(rules, "write")) {
		toolActions.push("write");
	}
	for (const toolAction of toolActions) {
		checks.push({
			action: toolAction,
			resource: absolute,
			aliases: [...aliases, rawPath],
			save: toolAction === "external_directory" ? `${absolute}` : absolute,
		});
	}
	return { checks };
}

function formatDetail(checks: readonly PendingCheck[], opaqueReason?: string): string {
	const lines: string[] = [];
	if (opaqueReason) {
		lines.push(
			`Shell command could not be verified by the static scanner (${opaqueReason}) and needs manual review.`,
		);
	}
	for (const check of checks) {
		lines.push(`- ${check.action}: ${check.resource}`);
	}
	return lines.join("\n");
}

interface ToolGate {
	resetSession: () => void;
	handleCall: (event: ToolCallEvent, ctx: ExtensionContext) => Promise<{ block: true; reason: string } | undefined>;
}

function createToolGate(options: PermissionsExtensionOptions): ToolGate {
	const sessionRules: Rule[] = [];
	let cachedUserRules: { key: string; rules: Rule[] } | undefined;

	const userRulesFor = (agentDir: string): Rule[] => {
		const pathKey = options.rulesFile === undefined ? path.join(agentDir, "permissions.json") : options.rulesFile;
		if (pathKey === null) return [];
		if (cachedUserRules && cachedUserRules.key === pathKey) return cachedUserRules.rules;
		const loaded = loadRulesFile(pathKey);
		cachedUserRules = { key: pathKey, rules: loaded };
		return loaded;
	};

	const effectiveRules = (cwd: string): Rule[] => {
		const agentDir = options.agentDir ?? getAgentDir();
		const projectFile =
			options.projectRulesFile === undefined ? path.join(cwd, ".pi", "permissions.json") : options.projectRulesFile;
		return [
			...(options.defaultRules ?? []),
			...userRulesFor(agentDir),
			...loadRulesFile(projectFile),
			...(options.rules ?? []),
			...sessionRules,
		];
	};

	const handleCall = async (event: ToolCallEvent, ctx: ExtensionContext) => {
		const cwd = options.cwd ?? ctx.cwd;
		const home = options.home ?? homedir();
		const baseRules = effectiveRules(cwd);
		if (baseRules.length === 0) return undefined;

		const { checks, opaqueReason } = buildToolChecks(event, baseRules, cwd, home, options);
		if (opaqueReason && checks.length === 0) {
			return {
				block: true as const,
				reason: `Portable shell scanner cannot analyze command: ${opaqueReason}. A shell deny rule is configured and the command cannot be checked against it; rewrite it without eval or dynamic command substitution.`,
			};
		}

		const denied: string[] = [];
		const asked: PendingCheck[] = [];
		for (const check of checks) {
			const result = evaluate(baseRules, check.action, check.resource, {
				directory: cwd,
				aliases: check.aliases,
				caseInsensitive: check.caseInsensitive,
				requireExplicitAllow: check.requireExplicitAllow,
			});
			if (result.effect === "deny") {
				denied.push(
					`${check.action}: ${check.resource}${result.matched ? ` (matched "${result.matched.pattern}")` : ""}`,
				);
			} else if (result.effect === "ask") {
				asked.push(check);
			}
		}

		if (denied.length > 0) {
			return { block: true as const, reason: `Permission denied by rule (${denied.join("; ")})` };
		}
		if (asked.length === 0) return undefined;

		const isHeadless =
			options.headless === true ||
			(options.confirm === undefined && (ctx.hasUI !== true || !ctx.ui || typeof ctx.ui.confirm !== "function"));
		if (isHeadless) {
			if (options.headlessAskEffect === "allow") return undefined;
			return {
				block: true as const,
				reason: `Permission requires approval but session is non-interactive; add an explicit allow rule in permissions.json (${asked.map((c) => `${c.action}: ${c.resource}`).join(", ")})`,
			};
		}

		const firstAction = asked[0]?.action ?? "bash";
		const title = asked.length === 1 ? `Allow ${firstAction}?` : `Allow ${asked.length} permission checks?`;
		const confirm = options.confirm ?? ((t: string, m: string) => ctx.ui.confirm(t, m));
		if (!(await confirm(title, formatDetail(asked, opaqueReason)))) {
			return { block: true as const, reason: "Permission denied by user" };
		}

		if (options.rememberApproved === true) {
			for (const check of asked) {
				if (check.save) sessionRules.push({ action: check.action, pattern: check.save, effect: "allow" });
			}
		}
		return undefined;
	};

	return {
		resetSession: () => {
			sessionRules.length = 0;
			cachedUserRules = undefined;
		},
		handleCall,
	};
}

export function createPermissionsExtension(options: PermissionsExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		const gate = createToolGate(options);
		pi.on("session_start", () => {
			gate.resetSession();
		});
		pi.on("tool_call", (event, ctx) => gate.handleCall(event, ctx));

		// Session-only "always allow" rules are transient by design and approval prompts block until answered.
		pi.on?.("session_before_unload", () => undefined);
	};
}

export default createPermissionsExtension();
