/**
 * Resolves the paths a patch names against the session working directory and, unless the caller opted
 * out, refuses any that leave it. The check follows symlinks: a path is resolved through the nearest
 * ancestor that exists, so `../../outside.txt` and a symlinked parent are both caught.
 */

import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { isPathWithin, resolvePath } from "../../utils/paths.ts";
import type { PatchHunk } from "./parser.ts";

export interface ResolvedHunk {
	readonly hunk: PatchHunk;
	/** The file the hunk reads and, unless it moves, writes. */
	readonly absolutePath: string;
	/** Where an update's `*** Move to:` sends the file, when it has one. */
	readonly moveAbsolutePath?: string;
}

export interface ResolveTargetsOptions {
	/** Let the patch touch files outside `cwd`. Default: false. */
	readonly allowOutsideCwd?: boolean;
}

/**
 * Every hunk of `hunks` with its absolute paths. Throws listing every path that leaves `cwd`, so a
 * model sees all of them at once instead of one per turn.
 */
export async function resolvePatchTargets(
	hunks: readonly PatchHunk[],
	cwd: string,
	options: ResolveTargetsOptions = {},
): Promise<ResolvedHunk[]> {
	const resolved: ResolvedHunk[] = [];
	// Every path the patch writes to, as the patch spelled it and where it lands.
	const named: Array<readonly [spelling: string, absolutePath: string]> = [];
	for (const hunk of hunks) {
		const absolutePath = resolveToCwd(hunk.path, cwd);
		named.push([hunk.path, absolutePath]);
		const movePath = hunk.type === "update" ? hunk.movePath : undefined;
		if (movePath === undefined) {
			resolved.push({ hunk, absolutePath });
			continue;
		}
		const moveAbsolutePath = resolveToCwd(movePath, cwd);
		named.push([movePath, moveAbsolutePath]);
		resolved.push({ hunk, absolutePath, moveAbsolutePath });
	}
	if (options.allowOutsideCwd === true) return resolved;

	const root = await realResolve(resolvePath(cwd));
	const failures: string[] = [];
	for (const [spelling, target] of named) {
		const escapeReason = await outsideRoot(root, target);
		if (escapeReason !== undefined) failures.push(`${spelling}: ${escapeReason}`);
	}
	if (failures.length > 0) {
		const listed = failures.map((failure) => `- ${failure}`).join("\n");
		throw new Error(
			`Refusing to apply the patch: ${failures.length} path(s) resolve outside the working directory.\n${listed}`,
		);
	}
	return resolved;
}

/** Why `target` is not inside `root`, or undefined when it is. */
async function outsideRoot(root: string, target: string): Promise<string | undefined> {
	const real = await realResolve(target);
	return isPathWithin(root, real) ? undefined : `resolves to ${real}, outside ${root}`;
}

/**
 * `absolutePath` with every symlink in it followed. A path that does not exist yet is resolved through
 * its nearest existing ancestor, so a new file in a symlinked folder is judged by where the folder leads.
 */
async function realResolve(absolutePath: string): Promise<string> {
	const missing: string[] = [];
	let current = absolutePath;
	for (;;) {
		try {
			const real = await realpath(current);
			return missing.length === 0 ? real : join(real, ...missing);
		} catch (error) {
			// A Node rejection is untyped: only a path that names nothing lets us try its parent.
			if (!isMissingEntry(error)) throw error;
			const parent = dirname(current);
			if (parent === current) return join(current, ...missing);
			missing.unshift(basename(current));
			current = parent;
		}
	}
}

/** Whether a Node rejection says the path names nothing, so a tool may treat it as a file to create. */
export function isMissingEntry(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}
