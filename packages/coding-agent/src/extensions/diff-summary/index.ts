/**
 * Opt-in `diff-summary` extension: parse unified diffs, summarize churn and risk.
 * Load explicitly or enable via the `diff-summary` flag / extension config.
 */

import { Type } from "typebox";
import type { ExecOptions, ExecResult } from "../../core/exec.ts";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { parseUnifiedDiff } from "./parse.ts";
import { formatDiffSummary, summarizeDiff } from "./summarize.ts";

export { type DiffFile, type DiffHunk, parseUnifiedDiff } from "./parse.ts";
export { type DiffSummary, formatDiffSummary, summarizeDiff } from "./summarize.ts";

export type ExecFn = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

export interface DiffSummaryExtensionOptions {
	exec?: ExecFn;
	cwd?: string;
}

export function createDiffSummaryExtension(options: DiffSummaryExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("diff-summary", {
			description: "Enable diff-summary helpers and risk summaries for patches",
			type: "boolean",
		});

		const runExec: ExecFn = options.exec ?? ((command, args, opts) => pi.exec(command, args, opts));

		pi.registerTool({
			name: "summarize_patch",
			label: "Summarize patch",
			description: "Summarize a unified diff: totals, largest files, renames, binaries, and explainable risk score.",
			parameters: Type.Object({
				patch: Type.String({ description: "Unified diff text (git diff output) to summarize" }),
			}),
			defaultActive: false,
			execute: async (_toolCallId, params) => {
				const files = parseUnifiedDiff(params.patch);
				const summary = summarizeDiff(files);
				return {
					content: [{ type: "text" as const, text: formatDiffSummary(summary) }],
					details: summary,
				};
			},
		});

		pi.registerCommand("diff-summary", {
			description: "Summarize the current git diff (optional git diff arguments)",
			handler: async (args, ctx) => {
				const extra = args.trim().length > 0 ? args.trim().split(/\s+/) : [];
				const cwd = options.cwd ?? ctx?.cwd;
				const result = await runExec("git", ["diff", "--no-color", ...extra], cwd ? { cwd } : undefined);
				if (result.code !== 0) {
					const msg = `git diff failed (exit ${result.code}): ${result.stderr.trim() || "unknown error"}`;
					ctx.ui.notify(msg, "error");
					return;
				}
				const summary = summarizeDiff(parseUnifiedDiff(result.stdout));
				ctx.ui.notify(formatDiffSummary(summary), "info");
			},
		});

		pi.on?.("session_before_unload", () => undefined);
	};
}

export default createDiffSummaryExtension();
