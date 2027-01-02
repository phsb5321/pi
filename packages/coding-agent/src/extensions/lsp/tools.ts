/** The three model-callable LSP tools: diagnostics, hover, definition. */

import { resolve } from "node:path";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { formatDiagnostics } from "./format.ts";
import type { LspDiagnosticsResult } from "./manager.ts";
import type { LspRuntime } from "./runtime.ts";

const diagnosticsSchema = Type.Object({
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description: "Files to check. Defaults to the files edited in this session.",
		}),
	),
});

const positionSchema = Type.Object({
	path: Type.String({ description: "File to inspect (relative or absolute)" }),
	line: Type.Number({ description: "Line number, counted from 0" }),
	character: Type.Number({ description: "Column within the line, counted from 0" }),
});

/** Diagnostics from the language servers for the given files, or for the files this session edited. */
export function createDiagnosticsToolDefinition(
	runtime: LspRuntime,
): ToolDefinition<typeof diagnosticsSchema, LspDiagnosticsResult> {
	return {
		name: "lsp_diagnostics",
		label: "lsp diagnostics",
		description:
			"Report language-server diagnostics (errors, warnings) for files. " +
			"Without paths it reports the files edited in this session.",
		promptSnippet: "Check files for language-server diagnostics",
		parameters: diagnosticsSchema,
		execute: async (_toolCallId, params: Static<typeof diagnosticsSchema>, signal, _onUpdate, ctx) => {
			const paths = (params.paths ?? [...runtime.touched]).map((path) => resolve(ctx.cwd, path));
			if (paths.length === 0) {
				return { content: [{ type: "text", text: "No files to check" }], details: { files: [], skipped: [] } };
			}
			const result = await runtime.manager.diagnosticsForPaths(paths, { signal });
			const text = formatDiagnostics(result.files, {
				maxPerFile: runtime.options.maxPerFile,
				maxTotal: runtime.options.maxTotal,
			});
			return { content: [{ type: "text", text: diagnosticsText(text, result) }], details: result };
		},
	};
}

function diagnosticsText(formatted: string, result: LspDiagnosticsResult): string {
	const lines: string[] = [];
	if (formatted !== "") lines.push(formatted);
	else if (result.files.length > 0) lines.push("No diagnostics reported");
	if (result.skipped.length > 0) lines.push(`No language server handled: ${result.skipped.join(", ")}`);
	return lines.length > 0 ? lines.join("\n") : "No diagnostics reported";
}

/** Hover text at a position, the way an editor shows it on mouse-over. */
export function createHoverToolDefinition(runtime: LspRuntime): ToolDefinition<typeof positionSchema, undefined> {
	return {
		name: "lsp_hover",
		label: "lsp hover",
		description: "Show the language server's hover text (type, signature, docs) at a position, counted from 0.",
		promptSnippet: "Show hover info for a position in a file",
		parameters: positionSchema,
		execute: async (_toolCallId, params: Static<typeof positionSchema>, signal, _onUpdate, ctx) => {
			const path = resolve(ctx.cwd, params.path);
			const text = await runtime.manager.hover(path, params.line, params.character, { signal });
			return { content: [{ type: "text", text: text === "" ? "No hover information" : text }], details: undefined };
		},
	};
}

/** Where the symbol at a position is defined. */
export function createDefinitionToolDefinition(runtime: LspRuntime): ToolDefinition<typeof positionSchema, undefined> {
	return {
		name: "lsp_definition",
		label: "lsp definition",
		description: "Find where the symbol at a position is defined. Line and column start at 0; results are 1-based.",
		promptSnippet: "Find the definition of a symbol",
		parameters: positionSchema,
		execute: async (_toolCallId, params: Static<typeof positionSchema>, signal, _onUpdate, ctx) => {
			const path = resolve(ctx.cwd, params.path);
			const targets = await runtime.manager.definition(path, params.line, params.character, { signal });
			const text = targets.length === 0 ? "No definition found" : targets.join("\n");
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
}
