/**
 * Language-server support as an extension: `lsp_diagnostics`, `lsp_hover` and `lsp_definition`, and
 * a note of the new errors after every edit.
 *
 * Everything here is opt-in. The tools are registered inactive; activate them with `--tools` or the
 * `defaultTools` setting. The after-edit note needs `--lsp` (or `autoDiagnosticsAfterEdit` for SDK
 * users), so without it the `tool_result` handler changes nothing.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { diagnosticsNote, editedPaths } from "./after-edit.ts";
import { type LspExtensionOptions, LspRuntime, resolveLspOptions } from "./runtime.ts";
import { createDefinitionToolDefinition, createDiagnosticsToolDefinition, createHoverToolDefinition } from "./tools.ts";

export type { LspClientOptions, LspServerConfig } from "./client.ts";
export type { LspFileDiagnostics } from "./format.ts";
export type { LspDiagnosticsResult } from "./manager.ts";
export type { LspExtensionOptions } from "./runtime.ts";

export function createLspExtension(options: LspExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		const runtime = new LspRuntime(resolveLspOptions(options, pi.getCwd()));
		pi.registerFlag("lsp", { description: "Enable LSP diagnostics integration", type: "boolean" });
		pi.registerTool({ ...createDiagnosticsToolDefinition(runtime), defaultActive: false });
		pi.registerTool({ ...createHoverToolDefinition(runtime), defaultActive: false });
		pi.registerTool({ ...createDefinitionToolDefinition(runtime), defaultActive: false });

		pi.on("tool_result", async (event, ctx) => {
			if (event.isError) return undefined;
			const paths = editedPaths(event, ctx.cwd);
			if (paths.length === 0) return undefined;
			// Tracked whether or not the note is enabled: `lsp_diagnostics` reports these files by default.
			for (const path of paths) runtime.touched.add(path);
			if (!runtime.options.autoDiagnosticsAfterEdit && pi.getFlag("lsp") !== true) return undefined;
			return diagnosticsNote(event, paths, runtime, ctx.signal);
		});

		pi.on?.("session_before_unload", () => {
			if (pi.getFlag("lsp") !== true && !runtime.options.autoDiagnosticsAfterEdit) return undefined;
			if (runtime.touched.size > 0)
				return { cancel: true, reason: "LSP client holds diagnostics state for edited files" };
			return undefined;
		});

		pi.on("session_shutdown", async () => {
			await runtime.stop();
		});
	};
}

export default createLspExtension();
