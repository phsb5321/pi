/** The `patch` tool: one multi-file patch envelope applied atomically to the working directory. */

import { type Static, Type } from "typebox";
import type { ExtensionContext, ToolDefinition } from "../../core/extensions/types.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "../../core/tools/tool-definition-wrapper.ts";
import { PATCH_TOOL_DESCRIPTION } from "./description.ts";
import type { PatchToolDetails } from "./plan.ts";
import { applyPatchText } from "./run.ts";

export const PATCH_TOOL_NAME = "patch";

export interface PatchToolOptions {
	/**
	 * Let a patch create, change or delete files outside the session working directory. Default: false,
	 * which rejects the whole patch when any of its paths resolves outside, symlinks followed.
	 */
	allowOutsideCwd?: boolean;
}

const patchSchema = Type.Object({
	patchText: Type.String({
		description:
			"The whole patch envelope, from the '*** Begin Patch' line to the '*** End Patch' line, with one section per file.",
	}),
});

export type PatchToolInput = Static<typeof patchSchema>;

/** The names models put the envelope under, `patchText` first. */
const PATCH_TEXT_KEYS = ["patchText", "patch", "patch_text", "text", "input"] as const;

function preparePatchArguments(input: unknown): PatchToolInput {
	// Wire input: a model may send the envelope as a bare string or under another name.
	if (typeof input === "string") return { patchText: input };
	if (!input || typeof input !== "object") return input as PatchToolInput;
	const args = input as Record<string, unknown>;
	for (const key of PATCH_TEXT_KEYS) {
		const value = args[key];
		if (typeof value === "string") return { patchText: value };
	}
	return input as PatchToolInput;
}

export function createPatchToolDefinition(
	cwd: string,
	options: PatchToolOptions = {},
): ToolDefinition<typeof patchSchema, PatchToolDetails> {
	return {
		name: PATCH_TOOL_NAME,
		label: PATCH_TOOL_NAME,
		description: PATCH_TOOL_DESCRIPTION,
		promptSnippet: "Apply a multi-file patch that adds, updates, moves and deletes files in one call",
		promptGuidelines: [
			"Use patch when one change spans several files; every section is checked before anything is written.",
			"Anchor an update chunk with '@@ <line>' when its context lines appear more than once in the file.",
		],
		parameters: patchSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		prepareArguments: preparePatchArguments,
		// A patch reads the files it changes, so it must not run beside another write to them.
		executionMode: "sequential",
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		async execute(
			_toolCallId,
			{ patchText }: PatchToolInput,
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			const result = await applyPatchText(patchText, ctx?.cwd || cwd, options, signal);
			return { content: [{ type: "text", text: result.summary }], details: result.details };
		},
	};
}

export function createPatchTool(cwd: string, options?: PatchToolOptions): TypeBoxAgentTool<typeof patchSchema> {
	return wrapToolDefinition(createPatchToolDefinition(cwd, options));
}
