import os from "node:os";

/**
 * One documented load factor from the environment: the observed run-queue depth per core, floor 1.
 * `PI_TEST_LOAD_FACTOR` overrides it with a fixed factor.
 *
 * Wall-clock deadlines in timing-sensitive tests are multiplied by this factor, so a contended
 * machine turns a scheduling delay into a longer deadline instead of a failure. No assertion,
 * no retry and no skip depends on it.
 */
export function loadFactor(): number {
	const override = Number(process.env.PI_TEST_LOAD_FACTOR);
	if (Number.isFinite(override) && override > 0) return override;
	const cores = Math.max(1, typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length);
	const load = os.loadavg()[0] ?? 0;
	return Math.max(1, Math.ceil(load / cores));
}

/** A wall-clock deadline in milliseconds, scaled by the environment's load factor. */
export function scaleDeadline(ms: number): number {
	return Math.ceil(ms * loadFactor());
}
