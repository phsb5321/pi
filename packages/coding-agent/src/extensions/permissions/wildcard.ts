/**
 * Glob-style wildcard matching ported from OpenCode's util/wildcard.ts.
 *
 * `*` becomes `.*`, `?` becomes `.`, regex-special characters are escaped, `\` is normalized to `/`,
 * and a trailing `" *"` compiles to `"( .*)?"` so `"git status *"` also matches bare `"git status"`.
 */

/** Windows matches without case by default; `ignoreCase` overrides per call (e.g. darwin file rules). */
export function wildcardMatch(input: string, pattern: string, ignoreCase?: boolean): boolean {
	const foldCase = ignoreCase ?? process.platform === "win32";
	const normalized = input.replaceAll("\\", "/");
	let escaped = pattern
		.replaceAll("\\", "/")
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");

	if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`;

	return new RegExp(`^${escaped}$`, foldCase ? "si" : "s").test(normalized);
}

/** True when `pattern` matches every possible string (`*`, `**`, `* *`, etc.). */
export function isUniversalPattern(pattern: string): boolean {
	return /^\*+(?: \*)?$/.test(pattern);
}

/** Path actions ignore case on macOS/Windows; non-path actions (commands) only on Windows. */
export function ignoresCase(action: string, resource?: string, explicit?: boolean): boolean {
	if (explicit !== undefined) return explicit;
	const pathActions = action === "external_directory" || action === "read" || action === "edit" || action === "write";
	if (!pathActions) return process.platform === "win32";
	if (resource !== undefined && /^(?:[A-Za-z]:[\\/]|\/\/|\\\\)/.test(resource)) return true;
	return process.platform === "darwin" || process.platform === "win32";
}
