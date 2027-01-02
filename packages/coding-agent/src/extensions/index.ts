import type { InlineExtension } from "../core/extensions/types.ts";
import autoFormatExtension from "./auto-format/index.ts";
import backgroundJobsExtension from "./background-jobs/index.ts";
import codemodeExtension from "./codemode/index.ts";
import harnessReflectExtension from "./harness-reflect/index.ts";
import { createHarness2Extension } from "./harness2/index.ts";
import homeMemoryExtension from "./home-memory/index.ts";
import httpCassetteExtension from "./http-cassette/index.ts";
import llamaExtension from "./llama/index.ts";
import lspExtension from "./lsp/index.ts";
import mcpExtension from "./mcp/index.ts";
import permissionsExtension from "./permissions/index.ts";
import snapshotExtension from "./snapshot/index.ts";
import todoExtension from "./todo/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

/**
 * Default experience-library directory used by the opt-in Harness² lessons extension. The lessons
 * flag (`--harness2-lessons`) has no default value, so the system prompt is untouched unless requested.
 */
function defaultExperienceLibraryDir(): string {
	return process.env.PI_HARNESS2_LIBRARY_DIR || ".pi/harness2/library";
}

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	// Ported opt-in extensions (OpenCode concepts & Harness²). All tools register `defaultActive: false`
	// and all flags have no default (`false`/passthrough), so default prompts and behavior stay unchanged.
	// Disable any of them with `-builtin:<name>` in settings.json `extensions`.
	{ name: "todo", factory: todoExtension, builtin: true, replaceable: true },
	{ name: "background-jobs", factory: backgroundJobsExtension, builtin: true, replaceable: true },
	{ name: "auto-format", factory: autoFormatExtension, builtin: true, replaceable: true },
	{ name: "permissions", factory: permissionsExtension, builtin: true, replaceable: true },
	{ name: "http-cassette", factory: httpCassetteExtension, builtin: true, replaceable: true },
	{ name: "lsp", factory: lspExtension, builtin: true, replaceable: true },
	{ name: "snapshot", factory: snapshotExtension, builtin: true, replaceable: true },
	{ name: "home-memory", factory: homeMemoryExtension, builtin: true, replaceable: true },
	{ name: "harness-reflect", factory: harnessReflectExtension, builtin: true, replaceable: true },
	{
		name: "harness2",
		factory: createHarness2Extension({ libraryDir: defaultExperienceLibraryDir() }),
		builtin: true,
		replaceable: true,
	},
];
