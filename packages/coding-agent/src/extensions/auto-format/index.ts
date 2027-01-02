/**
 * Auto-format extension: runs formatters after edit/write/patch tool calls.
 * Opt-in via --flag auto-format or options.enabled = true.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import type { BuiltinFormatter } from "./presets.ts";
import { BUILTIN_FORMATTERS, DEFAULT_FORMATTER_ORDER } from "./presets.ts";
import { formatFile } from "./runner.ts";

export interface AutoFormatExtensionOptions {
	enabled?: boolean;
	cwd?: string;
	formatters?: BuiltinFormatter[];
	disabledFormatters?: string[];
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

export function createAutoFormatExtension(options: AutoFormatExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("auto-format", {
			description: "Format files after edit/write/patch tool calls",
			type: "boolean",
		});

		pi.on("tool_result", async (event, ctx) => {
			const isActive = pi.getFlag("auto-format") === true || options.enabled === true;
			if (!isActive || event.isError) return undefined;

			const paths: string[] = [];

			if (event.toolName === "edit" || event.toolName === "write") {
				const p = (event.input as { path?: unknown }).path;
				if (typeof p === "string") paths.push(p);
			} else if (event.toolName === "patch") {
				const ev = event as { details?: { files?: Array<{ path?: string }> } };
				const files = ev.details?.files;
				if (Array.isArray(files)) {
					for (const f of files) {
						if (typeof f.path === "string") paths.push(f.path);
					}
				}
			} else {
				return undefined;
			}

			if (paths.length === 0) return undefined;

			const dedupedPaths = [...new Set(paths)].slice(0, 32);
			const effectiveCwd = ctx?.cwd ?? options.cwd ?? process.cwd();

			const orderedDefaults = DEFAULT_FORMATTER_ORDER.map((id) =>
				BUILTIN_FORMATTERS.find((f) => f.id === id),
			).filter((f): f is BuiltinFormatter => f !== undefined);
			const presets = options.formatters ? [...options.formatters, ...orderedDefaults] : undefined;

			const lines: string[] = [];
			for (const filePath of dedupedPaths) {
				const result = await formatFile(filePath, {
					presets,
					cwd: effectiveCwd,
					timeoutMs: options.timeoutMs,
					env: options.env,
					disabledIds: options.disabledFormatters,
				});
				if (result.changed || !result.ok) {
					lines.push(result.message);
				}
			}

			if (lines.length === 0) return undefined;

			return {
				content: [...event.content, { type: "text" as const, text: `\n\n[auto-format]\n${lines.join("\n")}` }],
				structuredContent: event.structuredContent,
			};
		});

		// Stateless after tool_result; nothing to lose on unload.
		pi.on?.("session_before_unload", () => undefined);
		pi.registerCommand("auto-format", {
			description: "Format a single file with the configured formatter",
			handler: async (args, ctx) => {
				const filePath = args.trim();
				if (!filePath) {
					ctx.ui.notify("Usage: /auto-format <path>", "warning");
					return;
				}

				const effectiveCwd = ctx.cwd ?? options.cwd ?? process.cwd();
				const orderedDefaults = DEFAULT_FORMATTER_ORDER.map((id) =>
					BUILTIN_FORMATTERS.find((f) => f.id === id),
				).filter((f): f is BuiltinFormatter => f !== undefined);
				const presets = options.formatters ? [...options.formatters, ...orderedDefaults] : undefined;

				const result = await formatFile(filePath, {
					presets,
					cwd: effectiveCwd,
					timeoutMs: options.timeoutMs,
					env: options.env,
					disabledIds: options.disabledFormatters,
				});
				ctx.ui.notify(result.message, result.ok ? "info" : "warning");
			},
		});
	};
}

export default createAutoFormatExtension();
