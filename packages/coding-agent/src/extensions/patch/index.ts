/**
 * The `patch` tool as an extension: OpenCode's `*** Begin Patch` … `*** End Patch` envelope, which adds,
 * updates, moves and deletes several files in one call. The CLI loads it as a built-in extension; SDK
 * users add `createPatchExtension()` to their extension factories.
 *
 * `patch` is registered inactive, so nothing changes until it is activated with `--tools patch`, the
 * `defaultTools` setting, or `setActiveTools()`. The `/patch` command applies an envelope by hand.
 */

import { readFile } from "node:fs/promises";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { PATCH_GRAMMAR, PATCH_TOOL_DESCRIPTION } from "./description.ts";
import { applyPatchText } from "./run.ts";
import {
	createPatchTool,
	createPatchToolDefinition,
	PATCH_TOOL_NAME,
	type PatchToolInput,
	type PatchToolOptions,
} from "./tool.ts";

export type { PatchHunk, PatchParseResult, UpdateFileChunk } from "./parser.ts";
export { parsePatch } from "./parser.ts";
export type { PatchFileResult, PatchFileStatus, PatchToolDetails } from "./plan.ts";
export type { PatchRunResult } from "./run.ts";
export {
	applyPatchText,
	createPatchTool,
	createPatchToolDefinition,
	PATCH_GRAMMAR,
	PATCH_TOOL_DESCRIPTION,
	PATCH_TOOL_NAME,
};
export type { PatchToolInput, PatchToolOptions };

export interface PatchExtensionOptions extends PatchToolOptions {
	/** The directory paths in a patch are relative to. Default: the session working directory. */
	cwd?: string;
}

export function createPatchExtension(options: PatchExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		const { cwd: fixedCwd, ...toolOptions } = options;
		pi.registerTool({ ...createPatchToolDefinition(fixedCwd ?? pi.getCwd(), toolOptions), defaultActive: false });
		pi.on?.("session_before_unload", () => undefined);
		pi.registerCommand("patch", {
			description: "Apply a patch envelope given inline or as the path to a .patch file",
			handler: async (args, ctx) => {
				const given = args.trim();
				if (given === "") {
					ctx.ui.notify("Usage: /patch <*** Begin Patch …> or /patch <path to a .patch file>", "warning");
					return;
				}
				const cwd = fixedCwd ?? ctx.cwd;
				try {
					const patchText = given.includes("*** Begin Patch")
						? given
						: await readFile(resolveToCwd(given, cwd), "utf-8");
					const result = await applyPatchText(patchText, cwd, toolOptions, ctx.signal);
					ctx.ui.notify(result.summary, "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			},
		});
	};
}

export default createPatchExtension();
