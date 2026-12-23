/**
 * Where the bundled sharing tools are on disk, and which interpreter runs the Python ones.
 *
 * The tools are plain Python and Node programs that Pi starts as child processes, so they have to be real
 * files: they are copied next to the compiled code (`dist/sharing/assets`) and are never part of a bundle.
 * A source checkout that was not built yet has them under `src/sharing/assets`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getPackageDir, isBunBinary } from "../config.ts";

/**
 * The directory that holds the bundled sharing tools: the built copy when there is one, the source copy
 * otherwise. A compiled binary looks next to itself first. When no copy exists the built location is
 * returned, so that an error names the place where the tools are expected.
 */
export function sharingAssetsDir(): string {
	const packageDir = getPackageDir();
	const built = join(packageDir, "dist", "sharing", "assets");
	const candidates = [built, join(packageDir, "src", "sharing", "assets")];
	if (isBunBinary) candidates.unshift(join(packageDir, "sharing", "assets"));
	return candidates.find((candidate) => existsSync(candidate)) ?? built;
}

/** The path of one bundled sharing tool, given relative to the assets directory with `/` separators. */
export function resolveSharingAsset(relative: string): string {
	return join(sharingAssetsDir(), ...relative.split("/"));
}

/** The Python interpreter for the bundled Python tools: `PI_SHARING_PYTHON`, else `python3` from the PATH. */
export function sharingPython(): string {
	return process.env.PI_SHARING_PYTHON || "python3";
}

/**
 * The Node that runs the bundled Node tools: the one that runs Pi, or `node` from the PATH when Pi is a
 * compiled binary, which is its own program and cannot run a script file.
 */
export function sharingNode(): string {
	return isBunBinary ? "node" : process.execPath;
}
