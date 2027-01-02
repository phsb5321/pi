/**
 * Tool definitions for the personal memory workspace (`memory_list`, `memory_read`, `memory_write`, `memory_forget`).
 */

import { chmod, lstat, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { withFileMutationQueue } from "../../core/tools/file-mutation-queue.ts";
import {
	indexWorkspace,
	normalizeRel,
	readWorkspaceFile,
	resolveInsideWorkspace,
	type WORKSPACE_SUBDIRS,
} from "./workspace.ts";

const MAX_WRITE_CHARS = 64_000;
const MAX_FILE_CHARS = 256_000;
const LIST_CAP = 200;

const SubdirSchema = Type.Union([
	Type.Literal("memory"),
	Type.Literal("docs"),
	Type.Literal("scripts"),
	Type.Literal("skills"),
]);

export const DISABLED_MESSAGE = "Personal memory workspace is disabled (enable with --home-memory)";

export interface MemoryToolDeps {
	isActive: () => boolean;
	getWorkspaceDir: () => string;
}

export function createMemoryToolDefinitions(deps: MemoryToolDeps): ToolDefinition[] {
	return [createListTool(deps), createReadTool(deps), createWriteTool(deps), createForgetTool(deps)];
}

function ensureActive(deps: MemoryToolDeps): string {
	if (!deps.isActive()) throw new Error(DISABLED_MESSAGE);
	return deps.getWorkspaceDir();
}

function createListTool(deps: MemoryToolDeps): ToolDefinition {
	return {
		name: "memory_list",
		label: "Memory List",
		description:
			"List files in your personal cross-project workspace (memory/, docs/, scripts/, skills/). Use to discover saved preferences, notes and skills before asking the user or redoing work.",
		parameters: Type.Object({
			subdir: Type.Optional(SubdirSchema),
		}),
		defaultActive: false,
		async execute(_id, params: { subdir?: (typeof WORKSPACE_SUBDIRS)[number] }) {
			const root = ensureActive(deps);
			const index = await indexWorkspace(root, { maxEntries: 10_000 });
			const filtered = params.subdir
				? index.entries.filter((entry) => entry.relPath.startsWith(`${params.subdir}/`))
				: index.entries;
			const shown = filtered.slice(0, LIST_CAP);
			const lines = shown.map(
				(entry) => `${entry.relPath} (${entry.size} bytes)${entry.skippedSymlink ? " [symlink]" : ""}`,
			);
			if (filtered.length > LIST_CAP) lines.push(`+${filtered.length - LIST_CAP} more`);
			if (index.truncated) lines.push("[index truncated at byte budget]");
			const text = lines.length > 0 ? lines.join("\n") : "(workspace is empty)";
			return {
				content: [{ type: "text" as const, text }],
				details: { entries: shown.length, truncated: index.truncated },
			};
		},
	};
}

function createReadTool(deps: MemoryToolDeps): ToolDefinition {
	return {
		name: "memory_read",
		label: "Memory Read",
		description:
			"Read one file from your personal workspace by workspace-relative path (e.g. memory/preferences.md, docs/plan.md, skills/<name>/SKILL.md).",
		parameters: Type.Object({
			path: Type.String({ description: "Workspace-relative path inside memory/, docs/, scripts/ or skills/" }),
			maxChars: Type.Optional(
				Type.Number({ description: "Maximum characters to return (default 4000, head+tail clipped)" }),
			),
		}),
		defaultActive: false,
		async execute(_id, params: { path: string; maxChars?: number }) {
			const root = ensureActive(deps);
			const maxChars = params.maxChars !== undefined && params.maxChars > 0 ? params.maxChars : 4_000;
			const result = await readWorkspaceFile(root, params.path, maxChars);
			const suffix = result.truncated ? `\n\n[truncated: showing head/tail of ${result.size} bytes]` : "";
			return {
				content: [{ type: "text" as const, text: result.content + suffix }],
				details: { relPath: result.relPath, truncated: result.truncated, size: result.size },
			};
		},
	};
}

function createWriteTool(deps: MemoryToolDeps): ToolDefinition {
	return {
		name: "memory_write",
		label: "Memory Write",
		description:
			"Write or append a note, document, script or SKILL.md inside your personal workspace. Paths must be inside memory/, docs/, scripts/ or skills/. Never store passwords, tokens or private keys.",
		parameters: Type.Object({
			path: Type.String({ description: "Workspace-relative path inside memory/, docs/, scripts/ or skills/" }),
			content: Type.String({ description: "Text content to write (max 64,000 characters per call)" }),
			mode: Type.Optional(Type.Union([Type.Literal("replace"), Type.Literal("append")])),
		}),
		defaultActive: false,
		async execute(_id, params: { path: string; content: string; mode?: "replace" | "append" }) {
			const root = ensureActive(deps);
			const mode = params.mode ?? "replace";
			if (params.content.length > MAX_WRITE_CHARS) {
				throw new Error(`Write content exceeds ${MAX_WRITE_CHARS} character limit (got ${params.content.length})`);
			}
			const abs = resolveInsideWorkspace(root, params.path);
			const relPath = normalizeRel(params.path);

			return withFileMutationQueue(abs, async () => {
				// Re-check containment after acquiring the queue so symlink swaps between calls cannot escape.
				const safeAbs = resolveInsideWorkspace(root, relPath);
				await mkdir(path.dirname(safeAbs), { recursive: true, mode: 0o700 });
				const existing = await lstatOrUndefined(safeAbs);
				if (existing?.isDirectory()) throw new Error(`Cannot write to directory path: ${relPath}`);

				if (mode === "append") {
					let prior = "";
					try {
						prior = await readFile(safeAbs, "utf8");
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
					const combined = prior + params.content;
					if (combined.length > MAX_FILE_CHARS) {
						throw new Error(`Appended file would exceed ${MAX_FILE_CHARS} character limit`);
					}
					await writeFile(safeAbs, combined, { mode: 0o600 });
					await chmod(safeAbs, 0o600);
					return {
						content: [
							{
								type: "text" as const,
								text: `Appended ${params.content.length} chars to ${relPath} (${combined.length} chars total)`,
							},
						],
						details: { relPath, bytes: Buffer.byteLength(combined, "utf8"), mode },
					};
				}

				const handle = await open(safeAbs, "w", 0o600);
				try {
					await handle.writeFile(params.content, "utf8");
					await handle.chmod(0o600);
				} finally {
					await handle.close();
				}
				return {
					content: [
						{
							type: "text" as const,
							text: `Wrote ${params.content.length} chars to ${relPath}`,
						},
					],
					details: { relPath, bytes: Buffer.byteLength(params.content, "utf8"), mode },
				};
			});
		},
	};
}

function createForgetTool(deps: MemoryToolDeps): ToolDefinition {
	return {
		name: "memory_forget",
		label: "Memory Forget",
		description:
			"Delete a single file from your personal workspace when a note is stale or wrong. Never removes directories.",
		parameters: Type.Object({
			path: Type.String({ description: "Workspace-relative file path to delete" }),
		}),
		defaultActive: false,
		async execute(_id, params: { path: string }) {
			const root = ensureActive(deps);
			const abs = resolveInsideWorkspace(root, params.path);
			const relPath = normalizeRel(params.path);
			return withFileMutationQueue(abs, async () => {
				const st = await lstatOrUndefined(abs);
				if (!st) throw new Error(`File not found in workspace: ${relPath}`);
				if (st.isDirectory()) throw new Error(`refusing to remove directory: ${relPath}`);
				await rm(abs, { force: false });
				return {
					content: [{ type: "text" as const, text: `Deleted ${relPath}` }],
					details: { relPath, deleted: true },
				};
			});
		},
	};
}

async function lstatOrUndefined(abs: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
	try {
		return await lstat(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
