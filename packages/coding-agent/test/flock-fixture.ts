import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** Locate the actual Linux flock executable for isolated custody tests. */
export function testFlockPath(): string {
	const explicit = process.env.PI_TEST_FLOCK;
	const candidates = explicit
		? [explicit]
		: (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "flock"));
	for (const candidate of candidates) {
		if (!isAbsolute(candidate)) continue;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Only absolute executable paths are eligible.
		}
	}
	throw new Error("Linux writer-custody tests require util-linux flock");
}
