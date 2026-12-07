import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { SessionIndex } from "../src/core/session-index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

/**
 * Measure one way of opening a session file, in a fresh process, and print one JSON line.
 *
 * Usage: node --expose-gc --import ../src/experimental/source-resolver.ts session-index-arm.ts <current|indexed> <file>
 *
 * `pss_mib` and `heap_mib` are the growth from before the first open to after the last one and a
 * forced collection. `heap_mib` is what one open retains. `pss_mib` also holds the allocator
 * high-water of the five opens; `first_open_pss_mib` is the PSS growth after one open.
 */

const MiB = 1024 * 1024;
const OPENS = 5;
/** Entries an idle seat reads to show its last screen. */
const TAIL_ENTRIES = 40;

function pssBytes(): number {
	const rollup = readFileSync("/proc/self/smaps_rollup", "utf8");
	return Number(/Pss:\s+(\d+)/.exec(rollup)?.[1] ?? 0) * 1024;
}

/** Three passes: the indexes and managers of earlier opens are unreachable and are freed. */
function collect(): void {
	for (let pass = 0; pass < 3; pass++) globalThis.gc?.();
}

function sample(): { heap: number; pss: number } {
	collect();
	return { heap: process.memoryUsage().heapUsed, pss: pssBytes() };
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

const [arm, file] = process.argv.slice(2);
if ((arm !== "current" && arm !== "indexed") || !file) {
	console.error("usage: session-index-arm.ts <current|indexed> <file>");
	process.exit(64);
}

const before = sample();
const openMs: number[] = [];
let held: SessionManager | SessionIndex | undefined;
let first: { heap: number; pss: number } | undefined;
for (let i = 0; i < OPENS; i++) {
	const started = performance.now();
	if (arm === "current") {
		// The reader before the index: open and parse every entry.
		held = SessionManager.open(file);
		held.getEntries();
	} else {
		held = SessionIndex.open(file);
	}
	openMs.push(performance.now() - started);
	if (i === 0) first = sample();
}
const after = sample();

let tailMs = 0;
let tailHeapMiB: number | undefined;
if (held instanceof SessionIndex) {
	const tailStarted = performance.now();
	const tail = held.readTail(TAIL_ENTRIES);
	tailMs = performance.now() - tailStarted;
	if (tail.length !== Math.min(TAIL_ENTRIES, held.size)) throw new Error("short tail read");
	tailHeapMiB = (sample().heap - after.heap) / MiB;
}

console.log(
	JSON.stringify({
		arm,
		open_ms: Number(median(openMs).toFixed(3)),
		pss_mib: Number(((after.pss - before.pss) / MiB).toFixed(2)),
		heap_mib: Number(((after.heap - before.heap) / MiB).toFixed(2)),
		first_open_pss_mib: Number(((first!.pss - before.pss) / MiB).toFixed(2)),
		tail_entries: TAIL_ENTRIES,
		tail_ms: Number(tailMs.toFixed(3)),
		tail_heap_mib: tailHeapMiB === undefined ? undefined : Number(tailHeapMiB.toFixed(2)),
		baseline_pss_mib: Number((before.pss / MiB).toFixed(1)),
		baseline_heap_mib: Number((before.heap / MiB).toFixed(1)),
	}),
);
