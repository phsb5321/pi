/**
 * Config parsing for permission rulesets. Accepts OpenCode nested or flat JSON maps, ordered Rule[]
 * arrays, or raw permission strings (`"allow"` / `"ask"` / `"deny"`). Within a map keys are iterated
 * in insertion order, and later entries have higher precedence under last-match-wins.
 */

import { existsSync, readFileSync } from "node:fs";
import type { PermissionEffect, Rule } from "./policy.ts";

const EFFECTS = new Set<string>(["allow", "ask", "deny"]);

function isEffect(value: unknown): value is PermissionEffect {
	return typeof value === "string" && EFFECTS.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRuleArray(items: readonly unknown[]): Rule[] {
	const rules: Rule[] = [];
	for (const item of items) {
		// Trust boundary: config files and `raw: unknown` inputs may hold arbitrary values.
		if (!isRecord(item)) continue;
		const name =
			typeof item.permission === "string"
				? item.permission
				: typeof item.action === "string"
					? item.action
					: undefined;
		const pattern =
			typeof item.pattern === "string"
				? item.pattern
				: typeof item.resource === "string"
					? item.resource
					: typeof item.pattern === "undefined" && typeof item.resource === "undefined"
						? "*"
						: undefined;
		const effect = isEffect(item.effect) ? item.effect : isEffect(item.action) ? item.action : undefined;
		if (name !== undefined && pattern !== undefined && effect !== undefined) {
			rules.push({ action: name, pattern, effect });
		}
	}
	return rules;
}

function normalizeActionMap(map: Record<string, unknown>): Rule[] {
	const rules: Rule[] = [];
	for (const [action, patterns] of Object.entries(map)) {
		if (isEffect(patterns)) {
			rules.push({ action, pattern: "*", effect: patterns });
		} else if (isRecord(patterns)) {
			for (const [pattern, effect] of Object.entries(patterns)) {
				if (isEffect(effect)) rules.push({ action, pattern, effect });
			}
		}
	}
	return rules;
}

/**
 * Normalize config shapes into an ordered `Rule[]` (lowest precedence first, insertion order preserved):
 * - `{ permissions: { bash: { "*": "ask", "ls *": "allow" } } }`
 * - `{ bash: { "*": "ask" }, read: "deny" }` (or OpenCode `permission` key)
 * - `[{ action, pattern, effect }]` or OpenCode `[{ permission, resource, action }]` / `{ action, resource, action }`
 */
export function normalizeRulesConfig(raw: unknown): Rule[] {
	if (raw === null || raw === undefined) return [];
	if (typeof raw === "string") {
		if (isEffect(raw)) return [{ action: "*", pattern: "*", effect: raw }];
		try {
			return normalizeRulesConfig(JSON.parse(raw));
		} catch {
			return [];
		}
	}
	if (Array.isArray(raw)) return normalizeRuleArray(raw);
	if (!isRecord(raw)) return [];

	if (Array.isArray(raw.rules)) return normalizeRuleArray(raw.rules);
	if (isRecord(raw.permissions)) return normalizeActionMap(raw.permissions);
	if (isRecord(raw.permission)) return normalizeActionMap(raw.permission);

	// OpenCode Permission.Rule wire objects use `action` as the effect when `permission` names the permission.
	if (isEffect(raw.action) || isEffect(raw.effect)) {
		const asRules = normalizeRuleArray([raw]);
		if (asRules.length > 0) return asRules;
	}
	return normalizeActionMap(raw);
}

/** Read a JSON permission file if it exists; missing or malformed files yield `[]`. */
export function loadRulesFile(path: string | null | undefined): Rule[] {
	if (!path || !existsSync(path)) return [];
	try {
		return normalizeRulesConfig(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return [];
	}
}

export interface RulesPaths {
	/** User-level permissions.json; `null` disables. */
	rulesFile?: string | null;
	/** Project-level .pi/permissions.json; `null` disables. */
	projectRulesFile?: string | null;
	rules?: Rule[];
	defaultRules?: Rule[];
}

/** Merge defaults -> user file -> project file -> programmatic rules (later rules win). */
export function mergeRuleSources(paths: RulesPaths): Rule[] {
	return [
		...(paths.defaultRules ?? []),
		...loadRulesFile(paths.rulesFile),
		...loadRulesFile(paths.projectRulesFile),
		...(paths.rules ?? []),
	];
}
