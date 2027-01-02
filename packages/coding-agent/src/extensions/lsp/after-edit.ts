/** The diagnostics note appended to an `edit`, `write` or `patch` result. */

import { resolve } from "node:path";
import type { ToolResultEvent, ToolResultEventResult } from "../../core/extensions/types.ts";
import { formatDiagnostics } from "./format.ts";
import type { LspRuntime } from "./runtime.ts";

export const LSP_DIAGNOSTICS_HEADER = "[LSP diagnostics]";

const EDIT_TOOLS = new Set(["edit", "write", "patch"]);

/** Absolute paths a successful edit, write or patch result changed. Empty for every other tool. */
export function editedPaths(event: ToolResultEvent, cwd: string): string[] {
	if (!EDIT_TOOLS.has(event.toolName)) return [];
	const paths: string[] = [];
	// Schema-checked arguments: the tools declare `path`, but a custom `patch` tool may not.
	if (typeof event.input.path === "string") paths.push(resolve(cwd, event.input.path));
	for (const path of patchedPaths(event.details)) paths.push(resolve(cwd, path));
	return [...new Set(paths)];
}

/** `patch` applies several files in one call and names them in its details; they are another tool's wire format. */
function patchedPaths(details: unknown): string[] {
	const files = (details as { files?: unknown } | null | undefined)?.files;
	if (!Array.isArray(files)) return [];
	return files
		.map((file) => (typeof file === "string" ? file : (file as { path?: unknown } | null)?.path))
		.filter((path): path is string => typeof path === "string");
}

/**
 * Collects diagnostics for the changed files and appends them to the tool result. Returns undefined
 * when nothing reaches `minSeverity`, so a clean edit keeps its result exactly as the tool wrote it.
 */
export async function diagnosticsNote(
	event: ToolResultEvent,
	paths: string[],
	runtime: LspRuntime,
	signal: AbortSignal | undefined,
): Promise<ToolResultEventResult | undefined> {
	const { files } = await runtime.manager.diagnosticsForPaths(paths, {
		timeoutMs: runtime.options.diagnosticsTimeoutMs,
		signal,
	});
	const text = formatDiagnostics(files, {
		minSeverity: runtime.options.minSeverity,
		maxPerFile: runtime.options.maxPerFile,
		maxTotal: runtime.options.maxTotal,
	});
	if (text === "") return undefined;
	return {
		content: [...event.content, { type: "text", text: `\n\n${LSP_DIAGNOSTICS_HEADER}\n${text}` }],
		structuredContent: event.structuredContent,
	};
}
