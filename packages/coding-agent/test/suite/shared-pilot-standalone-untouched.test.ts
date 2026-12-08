/**
 * Without `--shared-host` (and without the `shared-host` subcommand) nothing in pi's startup path
 * touches the host code. Proved twice: by the static import graph from `src/main.ts`, and by a run
 * of the source entry with a loader hook that records every module it loads.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI, makeRoot, makeSeat, PACKAGE_ROOT } from "./fixtures/shared-pilot-fixture.ts";

const SOURCE_ENTRY = join(PACKAGE_ROOT, "src", "main.ts");
/** The executable source entry: it calls `main()`, which `src/main.ts` only exports. */
const SOURCE_CLI = join(PACKAGE_ROOT, "src", "cli.ts");
const SOURCE_ROOT = join(PACKAGE_ROOT, "src");
/** The host: its sessions, its transport, its process, and the module that exports them. */
const HOST_MODULES = [
	"core/shared-session-host.ts",
	"core/shared-session-lru.ts",
	"modes/shared-host/index.ts",
	"modes/shared-host/pilot-host.ts",
	"modes/shared-host/pilot-opener.ts",
	"modes/shared-host/presentation.ts",
	"modes/shared-host/socket-server.ts",
	"shared-pilot-host.ts",
];
/** The doors are loaded on request only. */
const DOOR_MODULES = ["modes/shared-host/cli.ts"];
/** Text that only host modules contain, for the bundle. */
const HOST_MARKERS = ["Shared socket server needs grantDir", "pi-shared-host: grant refused", "Shared host is closed"];
const DOOR_IMPORT = 'import("./modes/shared-host/cli.ts")';
/** Every import or re-export of a TypeScript file, except those that only bring types. */
const IMPORT_STATEMENT =
	/(?:^|[\n;])[ \t]*(?:import|export)\s+(type\s+)?[^"';]*?from\s*["']([^"']+)["']|(?:^|[\n;])[ \t]*import\s*["']([^"']+)["']/g;
/** A loader hook that appends the URL of every module it loads. */
const RECORDER = [
	'import { registerHooks } from "node:module";',
	'import { appendFileSync } from "node:fs";',
	"const out = process.env.PI_MODULE_LOG;",
	"registerHooks({",
	"\tload(url, context, nextLoad) {",
	'\t\tif (url.startsWith("file:")) appendFileSync(out, url + "\\n");',
	"\t\treturn nextLoad(url, context);",
	"\t},",
	"});",
	"",
].join("\n");

/** Runtime imports of a TypeScript file. */
function runtimeImports(file: string): string[] {
	const specs: string[] = [];
	for (const match of readFileSync(file, "utf8").matchAll(IMPORT_STATEMENT)) {
		if (match[1]) continue;
		const specifier = match[2] ?? match[3];
		if (specifier) specs.push(specifier);
	}
	return specs;
}

function resolveSpecifier(fromFile: string, specifier: string): string | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const base = resolve(dirname(fromFile), specifier);
	for (const candidate of [base, `${base}.ts`, base.replace(/\.js$/, ".ts"), join(base, "index.ts")]) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	return undefined;
}

/** Every source file a static import from `entry` reaches. */
function reachable(entry: string): Set<string> {
	const seen = new Set<string>();
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.pop() as string;
		if (seen.has(file)) continue;
		seen.add(file);
		for (const specifier of runtimeImports(file)) {
			const target = resolveSpecifier(file, specifier);
			if (target) queue.push(target);
		}
	}
	return seen;
}

function hostFiles(files: readonly string[]): string[] {
	return files.filter((file) => HOST_MODULES.includes(file));
}

describe("shared pilot: a standalone pi never loads the host", () => {
	it("by import graph: nothing statically reachable from src/main.ts is a host module or a door", () => {
		const reached = [...reachable(SOURCE_ENTRY)].map((file) => relative(SOURCE_ROOT, file));
		expect(reached.length).toBeGreaterThan(100);
		expect(hostFiles(reached)).toEqual([]);
		expect(reached).not.toContain("modes/shared-host/cli.ts");
		// The door is a dynamic import of main.ts, which is why the graph above cannot reach it.
		expect(readFileSync(SOURCE_ENTRY, "utf8")).toContain(DOOR_IMPORT);
	});

	it("by a run: --version and --help load no host module; the shared-host door loads itself and still no host", () => {
		const root = makeRoot();
		const seat = makeSeat(root, "seat");
		const recorder = join(root, "recorder.mjs");
		writeFileSync(recorder, RECORDER);
		const loaded = (label: string, args: readonly string[]) => {
			const log = join(root, `modules-${label}.log`);
			writeFileSync(log, "");
			const run = spawnSync(process.execPath, ["--import", recorder, SOURCE_CLI, ...args], {
				env: { ...seat.env({ PI_MODULE_LOG: log }), PI_OFFLINE: "1" },
				cwd: seat.cwd,
				encoding: "utf8",
				timeout: 90_000,
			});
			expect(run.status, run.stderr).toBe(0);
			const files = [
				...new Set(
					readFileSync(log, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((url) => fileURLToPath(url)),
				),
			]
				.filter((file) => file.startsWith(SOURCE_ROOT))
				.map((file) => relative(SOURCE_ROOT, file));
			expect(files).toContain("main.ts");
			return files;
		};
		for (const [label, args] of [
			["version", ["--version"]],
			["help", ["--help"]],
		] as const) {
			const files = loaded(label, args);
			expect(hostFiles(files)).toEqual([]);
			expect(files).not.toContain("modes/shared-host/cli.ts");
		}
		// The door itself is loaded on request, and it imports no host module.
		// `shared-host --help` prints the usage and exits 0, so the run is a plain door run.
		const door = loaded("door", ["shared-host", "--help"]);
		expect(door.filter((file) => DOOR_MODULES.includes(file))).toEqual(DOOR_MODULES);
		expect(hostFiles(door)).toEqual([]);
		rmSync(root, { recursive: true, force: true });
	});

	it.skipIf(!existsSync(CLI) || !CLI.endsWith("bundle/cli.js"))("the bundle holds no host code", () => {
		const files = readdirSync(dirname(CLI)).filter((name) => name.endsWith(".js"));
		expect(files.length).toBeGreaterThan(1);
		const text = files.map((name) => readFileSync(join(dirname(CLI), name), "utf8")).join("\n");
		for (const marker of HOST_MARKERS) expect(text.includes(marker), marker).toBe(false);
	});
});
