/**
 * Filesystem containment guard for experience library directories.
 * Refuses symlinked directory components under `rootDir` and verifies that the
 * nearest existing ancestor resolves inside `realpath(rootDir)`.
 */

import * as fsp from "node:fs/promises";
import * as path from "node:path";

function isInsideOrEqual(base: string, target: string): boolean {
	return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

async function lstatOrNull(p: string): Promise<import("node:fs").Stats | null> {
	try {
		return await fsp.lstat(p);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

/** Resolve nearest existing ancestor realpath (for not-yet-created target paths). */
async function realpathExistingAncestor(target: string): Promise<string> {
	let current = target;
	while (true) {
		try {
			return await fsp.realpath(current);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			const parent = path.dirname(current);
			if (parent === current) throw err;
			current = parent;
		}
	}
}

/**
 * Ensure `targetDir` is `rootDir` or a non-symlink directory beneath it.
 * `rootDir` itself is canonicalized via `realpath` so `/var` -> `/private/var` is allowed.
 */
export async function assertContainedDir(rootDir: string, targetDir: string): Promise<void> {
	await fsp.mkdir(rootDir, { recursive: true });
	const canonicalRoot = await fsp.realpath(rootDir);
	const lexicalRoot = path.resolve(rootDir);
	const lexicalTarget = path.resolve(targetDir);
	if (!isInsideOrEqual(lexicalRoot, lexicalTarget)) {
		throw new Error(`refusing to access path outside experience library root: ${targetDir}`);
	}

	// Walk every component beneath rootDir with lstat so symlinked directories
	// (including symlink loops and links pointing inside rootDir) are refused outright.
	const relSegments = path.relative(lexicalRoot, lexicalTarget).split(path.sep).filter(Boolean);
	let current = lexicalRoot;
	for (const segment of relSegments) {
		current = path.join(current, segment);
		const st = await lstatOrNull(current);
		if (!st) break; // deeper components do not exist yet
		if (st.isSymbolicLink()) {
			throw new Error(`refusing to access symlinked directory outside experience library root: ${current}`);
		}
	}

	const resolved = await realpathExistingAncestor(lexicalTarget);
	if (!isInsideOrEqual(canonicalRoot, resolved)) {
		throw new Error(`refusing to access directory outside experience library root: ${targetDir}`);
	}
}
