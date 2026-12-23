/**
 * Shared boot: one Node compile cache for every process that runs the same code.
 *
 * Node keeps compiled code in the directory `NODE_COMPILE_CACHE` names, and accepts an entry when the source
 * has the same length and checksum. The bundled `cache_dir.py` names a directory by the content of the code
 * instead, so code that changed never meets the cache of the code it was before, and processes that run the
 * same code share one directory. The hashing stays in that program: this file only starts it.
 *
 * `preload.mjs` does the same from inside a Node process (`node --import <preload>`); see its header for the
 * `SHARED_BOOT_*` variables it reads.
 */
import { execFile, spawnSync } from "node:child_process";
import { resolveSharingAsset, sharingPython } from "./asset-paths.ts";

/** The bundled preload module, for `node --import`. */
export function sharedBootPreloadPath(): string {
	return resolveSharingAsset("shared-boot/preload.mjs");
}

/**
 * The directory to give Node as `NODE_COMPILE_CACHE` for the code in `trees`: `root`, a slash, `k-` and 32
 * hexadecimal digits that depend on the content of every file of every tree. Nothing is created. Rejects when
 * Python cannot be started or a tree cannot be read.
 */
export function cacheDir(root: string, trees: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(sharingPython(), cacheDirArgs(root, trees), { encoding: "utf8" }, (error, stdout, stderr) => {
			if (error) reject(cacheDirError(error, stderr));
			else resolve(firstLine(stdout));
		});
	});
}

/** `cacheDir` for callers that cannot wait: it blocks until the program has answered. */
export function cacheDirSync(root: string, trees: readonly string[]): string {
	const result = spawnSync(sharingPython(), cacheDirArgs(root, trees), {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error) throw cacheDirError(result.error, result.stderr ?? "");
	if (result.status !== 0) throw new Error(`cache_dir.py ended with status ${result.status}: ${result.stderr.trim()}`);
	return firstLine(result.stdout);
}

/** `-I`: the program sees neither the environment's Python variables nor the user's site directory. */
function cacheDirArgs(root: string, trees: readonly string[]): string[] {
	return ["-I", resolveSharingAsset("shared-boot/cache_dir.py"), root, ...trees];
}

function cacheDirError(error: Error, stderr: string): Error {
	// Node reports a missing interpreter as ENOENT and a failed program with its exit status as `code`.
	const code = (error as NodeJS.ErrnoException).code;
	if (code === "ENOENT") return new Error(`${sharingPython()} was not found; set PI_SHARING_PYTHON`, { cause: error });
	return new Error(`cache_dir.py ended with status ${code}: ${stderr.trim()}`, { cause: error });
}

function firstLine(output: string): string {
	const end = output.indexOf("\n");
	return end < 0 ? output : output.slice(0, end);
}
