/**
 * Ruleset types and last-matching-rule-wins evaluation ported from OpenCode's permission/policy.ts.
 *
 * Rules are ordered from lowest to highest precedence: built-in defaults, user config, project config,
 * then session-saved rules. Within a ruleset the LAST rule matching both action (wildcard) and resource
 * (wildcard, or one of the supplied aliases) wins; default when nothing matches is `ask`.
 */

import { ignoresCase, isUniversalPattern, wildcardMatch } from "./wildcard.ts";

export type PermissionEffect = "allow" | "ask" | "deny";

export interface Rule {
	action: string;
	pattern: string;
	effect: PermissionEffect;
}

export interface EvaluateOptions {
	directory?: string;
	aliases?: string[];
	caseInsensitive?: boolean;
	/**
	 * When true, an `allow` rule only grants `action` if `rule.action === action` and `pattern` is not a
	 * universal wildcard (`*`, `**`, `* *`). Deny and ask rules are unaffected. Off by default (OpenCode's
	 * `evaluate` only restricts `explicitActions`); enable via `explicitExternalDirectoryAllow` for
	 * `external_directory` so a bare `"*": "allow"` does not auto-approve external paths.
	 */
	requireExplicitAllow?: boolean;
}

export interface EvaluateResult {
	effect: PermissionEffect;
	matched?: Rule;
}

/** OpenCode policy.ts explicitActions: allow must name the action exactly (not `"*"`). */
export const explicitActions: readonly string[] = ["artifact_publish", "handoff"];

function matchesAction(rule: Rule, action: string, requireExplicitAllow: boolean): boolean {
	if (
		rule.effect === "allow" &&
		rule.action !== action &&
		(requireExplicitAllow || explicitActions.includes(action))
	) {
		return false;
	}
	return wildcardMatch(action, rule.action, process.platform === "win32");
}

function matchesPattern(rule: Rule, values: readonly string[], action: string, options?: EvaluateOptions): boolean {
	if (options?.requireExplicitAllow && rule.effect === "allow" && isUniversalPattern(rule.pattern)) return false;
	return values.some((value) =>
		wildcardMatch(value, rule.pattern, ignoresCase(action, value, options?.caseInsensitive)),
	);
}

/** Last-matching rule in `ruleset` wins for `(action, resource)`. Default effect is `"ask"`. */
export function evaluate(
	ruleset: readonly Rule[],
	action: string,
	resource: string,
	options?: EvaluateOptions,
): EvaluateResult {
	const values = [resource, ...(options?.aliases ?? [])];
	for (let index = ruleset.length - 1; index >= 0; index--) {
		const rule = ruleset[index];
		if (!matchesAction(rule, action, options?.requireExplicitAllow === true)) continue;
		if (matchesPattern(rule, values, action, options)) return { effect: rule.effect, matched: rule };
	}
	return { effect: "ask" };
}

/** Combine multiple resource effects under the OpenCode lattice: `deny > ask > allow`. */
export function combineEffects(effects: readonly PermissionEffect[]): PermissionEffect {
	if (effects.includes("deny")) return "deny";
	if (effects.includes("ask")) return "ask";
	return "allow";
}

/**
 * True when any rule matching `action` can produce `deny` for some resource.
 * A later universal pattern (`*`, `**`, `* *`) resets previously reachable effects, matching OpenCode.
 */
export function hasDeny(ruleset: readonly Rule[], action: string): boolean {
	const reachable = new Set<PermissionEffect>(["ask"]);
	for (const rule of ruleset) {
		if (!matchesAction(rule, action, false)) continue;
		if (isUniversalPattern(rule.pattern)) {
			reachable.clear();
			reachable.add(rule.effect);
		} else {
			reachable.add(rule.effect);
		}
	}
	return reachable.has("deny");
}
