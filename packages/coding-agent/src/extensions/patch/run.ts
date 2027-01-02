/**
 * Applies a patch envelope to the file system: parse, resolve the paths, check every section against
 * the current files, then write. The writes run inside the file mutation queue of every path the patch
 * touches, and the files are read inside that queue, so a concurrent `edit` or `write` cannot slip
 * between the check and the write.
 */

import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { withFileMutationQueues } from "../../core/tools/file-mutation-queue.ts";
import { parsePatch } from "./parser.ts";
import { buildPatchPlan, type PatchFileResult, type PatchOperation, type PatchToolDetails } from "./plan.ts";
import { type ResolveTargetsOptions, resolvePatchTargets } from "./target.ts";

export interface PatchRunResult {
	/** One line per file, for the model and the user. */
	readonly summary: string;
	readonly details: PatchToolDetails;
}

/** Apply `patchText` under `cwd`. Throws with every reason the patch could not be applied. */
export async function applyPatchText(
	patchText: string,
	cwd: string,
	options: ResolveTargetsOptions = {},
	signal?: AbortSignal,
): Promise<PatchRunResult> {
	const parsed = parsePatch(patchText);
	if (!parsed.ok) throw new Error(parsed.error);
	if (parsed.hunks.length === 0) {
		throw new Error(
			"The patch contains no file sections. Add at least one '*** Add File:', '*** Delete File:' or '*** Update File:' section.",
		);
	}
	const resolved = await resolvePatchTargets(parsed.hunks, cwd, options);
	const lockPaths = [
		...new Set(
			resolved.flatMap((entry) =>
				entry.moveAbsolutePath ? [entry.absolutePath, entry.moveAbsolutePath] : [entry.absolutePath],
			),
		),
	].sort();

	// Do not reject from an abort event listener: that would release the mutation queue while an
	// in-flight filesystem operation may still finish. Checking between steps observes the same aborts.
	const throwIfAborted = (): void => {
		if (signal?.aborted) throw new Error("Operation aborted");
	};
	return withFileMutationQueues(lockPaths, async () => {
		throwIfAborted();
		const operations = await buildPatchPlan(resolved, throwIfAborted);
		return applyOperations(operations, throwIfAborted);
	});
}

async function applyOperations(
	operations: readonly PatchOperation[],
	throwIfAborted: () => void,
): Promise<PatchRunResult> {
	const done: PatchFileResult[] = [];
	for (const operation of operations) {
		try {
			throwIfAborted();
			await performOperation(operation);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const progress = done.length === 0 ? "No file was changed." : `Changed so far:\n${summarize(done)}`;
			throw new Error(`${reason}\n${progress}`);
		}
		done.push(operation.result);
	}
	return { summary: summarize(done), details: collectDetails(done) };
}

async function performOperation(operation: PatchOperation): Promise<void> {
	switch (operation.type) {
		case "write":
			await mkdir(dirname(operation.absolutePath), { recursive: true });
			await writeFile(operation.absolutePath, operation.content, "utf-8");
			return;
		case "remove":
			await unlink(operation.absolutePath);
			return;
		case "rename":
			await mkdir(dirname(operation.targetPath), { recursive: true });
			await writeFile(operation.targetPath, operation.content, "utf-8");
			await unlink(operation.absolutePath);
			return;
	}
}

function summarize(results: readonly PatchFileResult[]): string {
	const { totalAdded, totalRemoved } = collectDetails(results);
	const head = `Applied patch to ${results.length} file(s) (+${totalAdded} -${totalRemoved}):`;
	const lines = results.map((result) => {
		const where = result.movePath === undefined ? result.path : `${result.path} -> ${result.movePath}`;
		return `- ${result.status} ${where} (+${result.added} -${result.removed})`;
	});
	return [head, ...lines].join("\n");
}

function collectDetails(results: readonly PatchFileResult[]): PatchToolDetails {
	let totalAdded = 0;
	let totalRemoved = 0;
	for (const result of results) {
		totalAdded += result.added;
		totalRemoved += result.removed;
	}
	return { files: results, totalAdded, totalRemoved };
}
