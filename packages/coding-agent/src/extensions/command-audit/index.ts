/**
 * Command-audit extension: opt-in guard that inspects bash tool calls and blocks
 * destructive commands before they execute. Enable with --flag command-audit.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";

export interface Rule {
	id: string;
	pattern: RegExp;
	severity: "warn" | "block";
	reason: string;
}

export interface EvaluationResult {
	allowed: boolean;
	ruleId?: string;
	reason?: string;
	severity: "allow" | "warn" | "block";
}

export const DEFAULT_RULES: Rule[] = [
	{
		id: "rm-rf-root",
		pattern: /\brm\b[^|;&\n]*(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive)[^|;&\n]*\s\/(?:\s|\*|$)/i,
		severity: "block",
		reason: "Refuses recursive force deletion of the filesystem root (/)",
	},
	{
		id: "mkfs",
		pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/i,
		severity: "block",
		reason: "Refuses formatting a filesystem with mkfs",
	},
	{
		id: "dd-block-device",
		pattern: /\bdd\b[^|;&\n]*\bof=\/dev\/(?:sd|nvme|vd|hd|xvd|mmcblk|loop)/i,
		severity: "block",
		reason: "Refuses raw dd writes to a block device",
	},
	{
		id: "git-push-force-main",
		pattern:
			/\bgit\s+push\b(?=[^|;&\n]*(?:\bmain\b|\bmaster\b))(?=[^|;&\n]*(?:--force\b|-f\b|--force-with-lease\b))[^|;&\n]*/i,
		severity: "block",
		reason: "Refuses force-pushing to main or master",
	},
	{
		id: "fork-bomb",
		pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;?\s*:/,
		severity: "block",
		reason: "Refuses shell fork bomb",
	},
	{
		id: "chmod-777-root",
		pattern: /\bchmod\b[^|;&\n]*\b777\s+\/(?:\s|$)/i,
		severity: "block",
		reason: "Refuses world-writable permissions on the root directory",
	},
	{
		id: "sudo-usage",
		pattern: /(?:^|[\s|;&])sudo\s+\S/,
		severity: "warn",
		reason: "Elevated privileges via sudo",
	},
];

function matches(rule: Rule, command: string): boolean {
	const flags = rule.pattern.flags.replace(/g/g, "");
	return new RegExp(rule.pattern.source, flags).test(command);
}

export function evaluateCommand(command: string, rules: Rule[] = DEFAULT_RULES): EvaluationResult {
	let warning: EvaluationResult | undefined;
	for (const rule of rules) {
		if (!matches(rule, command)) continue;
		const result: EvaluationResult = {
			allowed: rule.severity !== "block",
			ruleId: rule.id,
			reason: rule.reason,
			severity: rule.severity,
		};
		if (rule.severity === "block") return result;
		warning ??= result;
	}
	return warning ?? { allowed: true, severity: "allow" };
}

export function formatAuditLog(command: string, result: EvaluationResult): string {
	const label = result.severity.toUpperCase();
	const id = result.ruleId ? ` (${result.ruleId})` : "";
	const detail = result.reason ? ` - ${result.reason}` : "";
	return `[command-audit] ${label}${id}: ${command}${detail}`;
}

export function createCommandAuditExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("command-audit", {
			description: "Block destructive bash commands via pattern rules",
			type: "boolean",
		});

		pi.on?.("session_before_unload", () => undefined);

		pi.on?.("tool_call", (event) => {
			if (pi.getFlag("command-audit") !== true) return undefined;
			if (event.toolName !== "bash") return undefined;
			const command = (event.input as { command?: unknown }).command;
			if (typeof command !== "string" || command.trim().length === 0) return undefined;
			const result = evaluateCommand(command);
			if (!result.allowed) {
				return { block: true, reason: formatAuditLog(command, result) };
			}
			return undefined;
		});
	};
}

export default createCommandAuditExtension();
