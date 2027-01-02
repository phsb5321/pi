/**
 * Turns resolved hunks into the exact file operations a patch performs. Every hunk is checked against
 * the files on disk first and the whole patch is rejected if any one fails, so a patch either applies
 * completely or writes nothing at all.
 */

import { readFile } from "node:fs/promises";
import * as Diff from "diff";
import { generateUnifiedPatch, normalizeToLF } from "../../core/tools/edit-diff.ts";
import { splitBom } from "../../utils/text.ts";
import { applyUpdateChunks } from "./apply.ts";
import type { PatchHunk } from "./parser.ts";
import { isMissingEntry, type ResolvedHunk } from "./target.ts";

export type PatchFileStatus = "added" | "modified" | "deleted" | "moved";

export interface PatchFileResult {
	/** The path as the patch spelled it. */
	readonly path: string;
	/** Where `*** Move to:` sent the file, when it did. */
	readonly movePath?: string;
	readonly status: PatchFileStatus;
	/** Lines this file gained. */
	readonly added: number;
	/** Lines this file lost. */
	readonly removed: number;
	/** Unified diff of the change, with four lines of context. */
	readonly diff: string;
}

export interface PatchToolDetails {
	readonly files: readonly PatchFileResult[];
	readonly totalAdded: number;
	readonly totalRemoved: number;
}

export type PatchOperation =
	| {
			readonly type: "write";
			readonly absolutePath: string;
			readonly content: string;
			readonly result: PatchFileResult;
	  }
	| { readonly type: "remove"; readonly absolutePath: string; readonly result: PatchFileResult }
	| {
			readonly type: "rename";
			readonly absolutePath: string;
			readonly targetPath: string;
			readonly content: string;
			readonly result: PatchFileResult;
	  };

/**
 * The operations `resolved` asks for, computed entirely in memory. Throws listing every section that
 * cannot be applied, before any of them is written.
 */
export async function buildPatchPlan(
	resolved: readonly ResolvedHunk[],
	throwIfAborted: () => void,
): Promise<PatchOperation[]> {
	const operations: PatchOperation[] = [];
	const failures: string[] = [];
	const written = new Set<string>();
	for (const entry of resolved) {
		throwIfAborted();
		const paths = entry.moveAbsolutePath ? [entry.absolutePath, entry.moveAbsolutePath] : [entry.absolutePath];
		const duplicate = paths.find((path) => written.has(path));
		if (duplicate !== undefined) {
			failures.push(`${entry.hunk.path}: another section of this patch already changes ${duplicate}`);
			continue;
		}
		try {
			const built = await buildOperation(entry);
			if (!built.ok) {
				failures.push(`${entry.hunk.path}: ${built.error}`);
				continue;
			}
			operations.push(built.operation);
			written.add(entry.absolutePath);
			if (entry.moveAbsolutePath) written.add(entry.moveAbsolutePath);
		} catch (error) {
			failures.push(`${entry.hunk.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (failures.length > 0) throw new Error(planFailure(failures, resolved.length));
	return operations;
}

function planFailure(failures: readonly string[], sections: number): string {
	const listed = failures.map((failure) => `- ${failure}`).join("\n");
	return `Patch not applied: ${failures.length} of ${sections} file section(s) failed.\n${listed}\nNothing was written.`;
}

type OperationBuild =
	| { readonly ok: true; readonly operation: PatchOperation }
	| { readonly ok: false; readonly error: string };

async function buildOperation(entry: ResolvedHunk): Promise<OperationBuild> {
	const { hunk } = entry;
	switch (hunk.type) {
		case "add":
			return buildAdd(hunk, entry.absolutePath);
		case "delete":
			return buildDelete(hunk, entry.absolutePath);
		case "update":
			return buildUpdate(hunk, entry.absolutePath, entry.moveAbsolutePath);
	}
}

async function buildAdd(hunk: Extract<PatchHunk, { type: "add" }>, absolutePath: string): Promise<OperationBuild> {
	const source = await readFileText(absolutePath);
	// A patch may carry its own byte order mark in the first `+` line; otherwise an overwrite keeps the file's.
	const next = splitBom(hunk.contents);
	const content = (next.bom === "" ? source.bom : next.bom) + applyEol(next.text, source.eol);
	const result = fileResult(hunk.path, undefined, source.exists ? "modified" : "added", source.text, next.text);
	return { ok: true, operation: { type: "write", absolutePath, content, result } };
}

async function buildDelete(
	hunk: Extract<PatchHunk, { type: "delete" }>,
	absolutePath: string,
): Promise<OperationBuild> {
	const source = await readFileText(absolutePath);
	if (!source.exists) return { ok: false, error: "cannot delete a file that does not exist" };
	const result = fileResult(hunk.path, undefined, "deleted", source.text, "");
	return { ok: true, operation: { type: "remove", absolutePath, result } };
}

async function buildUpdate(
	hunk: Extract<PatchHunk, { type: "update" }>,
	absolutePath: string,
	moveAbsolutePath: string | undefined,
): Promise<OperationBuild> {
	const source = await readFileText(absolutePath);
	if (!source.exists) return { ok: false, error: "cannot update a file that does not exist" };
	const updated = applyUpdateChunks(hunk.path, hunk.chunks, source.text);
	const content = (source.bom !== "" || updated.bom ? "\uFEFF" : "") + applyEol(updated.content, source.eol);
	if (moveAbsolutePath === undefined || moveAbsolutePath === absolutePath) {
		const result = fileResult(hunk.path, undefined, "modified", source.text, updated.content);
		return { ok: true, operation: { type: "write", absolutePath, content, result } };
	}
	if ((await readFileText(moveAbsolutePath)).exists) {
		return { ok: false, error: `cannot move onto '${hunk.movePath}': that file already exists` };
	}
	const result = fileResult(hunk.path, hunk.movePath, "moved", source.text, updated.content);
	return { ok: true, operation: { type: "rename", absolutePath, targetPath: moveAbsolutePath, content, result } };
}

interface FileText {
	/** The text with any byte order mark split off and CRLF normalized to LF; empty for a file that is not there. */
	readonly text: string;
	readonly bom: string;
	/** The line ending the file's first line break uses, which the patched file keeps. */
	readonly eol: "\n" | "\r\n";
	readonly exists: boolean;
}

async function readFileText(absolutePath: string): Promise<FileText> {
	let raw: string;
	try {
		raw = await readFile(absolutePath, "utf-8");
	} catch (error) {
		// A Node rejection is untyped: only a path that names nothing counts as a file to create.
		if (!isMissingEntry(error)) throw error;
		return { text: "", bom: "", eol: "\n", exists: false };
	}
	const { bom, text } = splitBom(raw);
	const firstBreak = text.indexOf("\n");
	const eol = firstBreak > 0 && text[firstBreak - 1] === "\r" ? "\r\n" : "\n";
	return { text: normalizeToLF(text), bom, eol, exists: true };
}

function applyEol(text: string, eol: "\n" | "\r\n"): string {
	return eol === "\n" ? text : text.replace(/\n/g, "\r\n");
}

function fileResult(
	path: string,
	movePath: string | undefined,
	status: PatchFileStatus,
	before: string,
	after: string,
): PatchFileResult {
	return {
		path,
		...(movePath === undefined ? {} : { movePath }),
		status,
		...diffCounts(before, after),
		diff: generateUnifiedPatch(movePath ?? path, before, after),
	};
}

/**
 * How many lines the change adds and removes. A created or deleted file is counted from its own lines,
 * because a line diff treats the empty string as one empty line and would count a line that is not there.
 */
function diffCounts(before: string, after: string): { added: number; removed: number } {
	if (before === "") return { added: countLines(after), removed: 0 };
	if (after === "") return { added: 0, removed: countLines(before) };
	let added = 0;
	let removed = 0;
	for (const part of Diff.diffLines(before, after)) {
		if (part.added) added += part.count;
		else if (part.removed) removed += part.count;
	}
	return { added, removed };
}

function countLines(text: string): number {
	if (text === "") return 0;
	const lines = text.split("\n");
	return text.endsWith("\n") ? lines.length - 1 : lines.length;
}
