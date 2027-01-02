/**
 * Personal cross-project workspace memory (`home-memory`).
 *
 * Ported from OpenCode's `HomeMemoryPlugin`: a persistent personal workspace outside project
 * repos with `memory/`, `docs/`, `scripts/` and `skills/`. Nothing in the workspace is loaded
 * into context automatically — only a short directory description is added to the system prompt
 * and `skills/` is offered to Pi's native skill discovery. All tools are inactive by default.
 *
 * Enable with `--home-memory` (plus `--personal-memory` or `--tools memory_list,memory_read,memory_write,memory_forget`
 * to activate the tools) or via `createHomeMemoryExtension({ enabled: true })` in the SDK.
 */

import { join } from "node:path";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createMemoryToolDefinitions } from "./tools.ts";
import { buildWorkspaceDescription, defaultWorkspaceDir, initWorkspace } from "./workspace.ts";

export * from "./maintenance.ts";
export { DISABLED_MESSAGE } from "./tools.ts";
export * from "./workspace.ts";

export interface HomeMemoryExtensionOptions {
	/** Force-enable the extension without requiring `--home-memory` (useful for SDK/tests). */
	enabled?: boolean;
	/** Override workspace directory; takes precedence over `--personal-memory-dir`. */
	workspaceDir?: string;
	/** Also activate the four memory_* tools when the extension is active. Default: false. */
	personalMemoryAutoActivate?: boolean;
}

const MEMORY_TOOL_NAMES = ["memory_list", "memory_read", "memory_write", "memory_forget"] as const;

export function createHomeMemoryExtension(options: HomeMemoryExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("home-memory", {
			description: "Enable personal cross-project workspace memory",
			type: "boolean",
		});
		pi.registerFlag("personal-memory-dir", {
			description: "Custom directory for personal workspace memory",
			type: "string",
		});
		pi.registerFlag("personal-memory", {
			description: "Enable personal workspace memory and activate its memory_* tools",
			type: "boolean",
		});

		const flagDir = (): string | undefined => {
			const value = pi.getFlag("personal-memory-dir");
			return typeof value === "string" && value.length > 0 ? value : undefined;
		};
		const getWorkspaceDir = (): string => options.workspaceDir ?? flagDir() ?? defaultWorkspaceDir();
		const isActive = (): boolean =>
			options.enabled === true || pi.getFlag("home-memory") === true || pi.getFlag("personal-memory") === true;

		for (const def of createMemoryToolDefinitions({ isActive, getWorkspaceDir })) {
			pi.registerTool({ ...def, defaultActive: false });
		}

		const activateMemoryTools = () => {
			const current = pi.getActiveTools();
			const merged = [...new Set([...current, ...MEMORY_TOOL_NAMES])];
			pi.setActiveTools(merged);
		};

		pi.on("session_start", async (_event, _ctx) => {
			if (!isActive()) return;
			await initWorkspace(getWorkspaceDir());
			if (pi.getFlag("personal-memory") === true || options.personalMemoryAutoActivate === true) {
				activateMemoryTools();
			}
		});

		pi.on("resources_discover", (_event, _ctx) => {
			if (!isActive()) return undefined;
			return { skillPaths: [join(getWorkspaceDir(), "skills")] };
		});

		pi.on("before_agent_start", (event, _ctx) => {
			if (!isActive()) return;
			const { sections } = event.systemPromptOptions;
			if (sections) sections["personal-memory"] = buildWorkspaceDescription(getWorkspaceDir());
		});

		// Memory tools read/write on disk; nothing in memory needs preserving.
		pi.on?.("session_before_unload", () => undefined);
		pi.registerCommand("personal-memory", {
			description: "Initialize or show the personal cross-project memory workspace directory",
			handler: async (args, ctx) => {
				const root = args.trim() || getWorkspaceDir();
				if (isActive()) await initWorkspace(root);
				ctx.ui.notify(
					`Personal memory workspace: ${root}${isActive() ? "" : " (inactive — pass --home-memory)"}`,
					"info",
				);
			},
		});
	};
}

export default createHomeMemoryExtension();
