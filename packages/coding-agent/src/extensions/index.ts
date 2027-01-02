import type { InlineExtension } from "../core/extensions/types.ts";
import autoFormatExtension from "./auto-format/index.ts";
import backgroundJobsExtension from "./background-jobs/index.ts";
import codemodeExtension from "./codemode/index.ts";
import compactionCapExtension from "./compaction-cap/index.ts";
import harnessReflectExtension from "./harness-reflect/index.ts";
import { createHarness2Extension } from "./harness2/index.ts";
import homeMemoryExtension from "./home-memory/index.ts";
import httpCassetteExtension from "./http-cassette/index.ts";
import llamaExtension from "./llama/index.ts";
import lspExtension from "./lsp/index.ts";
import mcpExtension from "./mcp/index.ts";
import patchExtension from "./patch/index.ts";
import permissionsExtension from "./permissions/index.ts";
import retryPolicyExtension from "./retry-policy/index.ts";
import snapshotExtension from "./snapshot/index.ts";
import subagentTaskExtension from "./subagent-task/index.ts";
import todoExtension from "./todo/index.ts";
import toolSearchExtension from "./tool-search/index.ts";
import webFetchExtension from "./webfetch/index.ts";
import workDisciplineExtension from "./work-discipline/index.ts";

/**
 * Default experience-library directory used by the opt-in Harness² lessons extension.
 * `PI_HARNESS2_LIBRARY_DIR` overrides it; the `--harness2-lessons` flag has no default value.
 */
function defaultExperienceLibraryDir(): string {
	return process.env.PI_HARNESS2_LIBRARY_DIR || ".pi/harness2/library";
}

/**
 * Built-in extensions loaded by Pi. The ported OpenCode / Harness² extensions are all opt-in:
 * - tools register `defaultActive: false`;
 * - flags omit `default` (boolean flags unset, http-cassette mode defaults to `passthrough`);
 * - every extension answers `session_before_unload` so shared-host idle unload keeps working;
 * - `goal` is deliberately not auto-loaded: it restores persisted active goals on `session_start`.
 */
export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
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
	{ name: "patch", factory: patchExtension, builtin: true, replaceable: true },
	{ name: "compaction-cap", factory: compactionCapExtension, builtin: true, replaceable: true },
	{ name: "retry-policy", factory: retryPolicyExtension, builtin: true, replaceable: true },
	{ name: "subagent-task", factory: subagentTaskExtension, builtin: true, replaceable: true },
	{ name: "webfetch", factory: webFetchExtension, builtin: true, replaceable: true },
	{ name: "work-discipline", factory: workDisciplineExtension, builtin: true, replaceable: true },
];
