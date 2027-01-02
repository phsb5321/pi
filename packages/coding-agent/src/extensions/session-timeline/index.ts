/**
 * Opt-in session-timeline extension: summarizes user prompts, edited files,
 * bash usage, tool calls, errors, and compactions from the current branch.
 */

import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { buildTimeline, renderTimelineMarkdown } from "./state.ts";

export {
	buildTimeline,
	renderTimelineMarkdown,
	type Timeline,
	type TimelinePrompt,
} from "./state.ts";

export interface TimelineOptions {
	/** Default maximum number of prompt previews to include in tool output markdown. */
	maxPrompts?: number;
}

const timelineSchema = Type.Object({
	maxPrompts: Type.Optional(Type.Number({ description: "Maximum number of user prompt previews to render." })),
});

export function createSessionTimelineExtension(options: TimelineOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on?.("session_before_unload", () => undefined);
		pi.registerTool({
			name: "session_timeline",
			label: "Session timeline",
			description: "Summarize user prompts, edited files, bash commands, tool usage, and errors in this session.",
			parameters: timelineSchema,
			defaultActive: false,
			async execute(_toolCallId, params: Static<typeof timelineSchema>, _signal, _onUpdate, ctx) {
				try {
					const timeline = buildTimeline(ctx.sessionManager.getBranch());
					const maxPrompts = params.maxPrompts ?? options.maxPrompts ?? 15;
					const markdown = renderTimelineMarkdown(timeline, maxPrompts);
					return { content: [{ type: "text", text: markdown }], details: timeline };
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text", text: `Failed to build session timeline: ${message}` }],
						details: undefined,
						isError: true,
					};
				}
			},
		});

		pi.registerCommand("timeline", {
			description: "Show a summary of the current session timeline",
			async handler(_args, ctx) {
				ctx.ui?.notify(renderTimelineMarkdown(buildTimeline(ctx.sessionManager.getBranch())), "info");
			},
		});
	};
}

export default createSessionTimelineExtension();
