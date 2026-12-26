/**
 * What an extension of a hosted seat sees as its process.
 *
 * Extensions read `process.env` and `process.cwd()`, and start child processes that inherit both. In a shared host those
 * belong to the host, so a seat would act for the wrong pane: wrong labels, wrong privacy checks, commands in the wrong
 * directory. Every seat already evaluates its own copy of each extension module; the loader gives that copy the pane's
 * environment and directory instead of the host's. Extensions need no change, and a standalone pi never uses this file.
 */
import * as childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Jiti } from "jiti";

/** The pane that an extension copy belongs to. */
export interface ExtensionSeat {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
}

type ModuleImport = (id: string, options?: object) => Promise<unknown>;

/** The seat as jiti hands it to each module copy, in its options under `seat`. */
export interface SeatScope {
	readonly process: NodeJS.Process;
	importFor(jiti: Jiti, own: ModuleImport): ModuleImport;
	requireFor(jiti: Jiti): Jiti;
}

/**
 * Put before the code of every extension module in a shared host. jiti passes its options on to nested and lazy imports,
 * so each copy finds the seat it was loaded for, however many seats load at once.
 */
export const SEAT_PROLOGUE =
	'"use strict";var process=require.options?.seat?.process??globalThis.process;' +
	"if(require.options?.seat){jitiImport=require.options.seat.importFor(require,jitiImport);" +
	"require=require.options.seat.requireFor(require)}";

type Callable = (...args: unknown[]) => unknown;

/** Adds the seat's cwd and env to the options of a child_process call, where the caller left them out. */
function withSeatOptions(args: unknown[], seat: NodeJS.Process): unknown[] {
	const at = args.findIndex(
		(arg, index) => index > 0 && typeof arg === "object" && arg !== null && !Array.isArray(arg),
	);
	const given = (at < 0 ? {} : args[at]) as childProcess.SpawnOptions;
	const options = { ...given, cwd: given.cwd ?? seat.cwd(), env: given.env ?? seat.env };
	if (at >= 0) return args.with(at, options);
	// The file, an optional argument list, then the options, then an optional callback.
	const callback = args.findIndex((arg) => typeof arg === "function");
	return args.toSpliced(callback < 0 ? args.length : callback, 0, options);
}

function seatChildProcess(seat: NodeJS.Process): object {
	const wrap = (original: Callable): Callable => {
		const wrapped: Callable = (...args) => original(...withSeatOptions(args, seat));
		// `promisify(execFile)` uses this version, which resolves with stdout and stderr.
		const promised = Reflect.get(original, promisify.custom) as Callable | undefined;
		if (promised)
			Object.defineProperty(wrapped, promisify.custom, {
				value: (...args: unknown[]) => promised(...withSeatOptions(args, seat)),
			});
		return wrapped;
	};
	const { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } = childProcess;
	const module: Record<string, unknown> = { ...childProcess };
	for (const [name, original] of Object.entries({ exec, execFile, execFileSync, execSync, fork, spawn, spawnSync }))
		module[name] = wrap(original as Callable);
	return { ...module, default: module, __esModule: true };
}

export function createSeatScope(seat: ExtensionSeat): SeatScope {
	// Not the frozen object that `ctx.env` returns: an extension may set a variable, and may compare the two to learn that
	// it runs in a shared host.
	const env = { ...seat.env };
	let cwd = seat.cwd;
	const own: Record<PropertyKey, unknown> = {
		env,
		cwd: () => cwd,
		chdir: (directory: string) => {
			cwd = resolve(cwd, directory);
		},
		exit: () => {
			throw new Error("An extension cannot end a shared host: process.exit() would close every seat on it");
		},
	};
	const view = (extra: Record<PropertyKey, unknown>) =>
		new Proxy(process, {
			get: (target, key, receiver) => (Object.hasOwn(extra, key) ? extra[key] : Reflect.get(target, key, receiver)),
		});
	const seatProcess = view(own);
	const processModule = view({ ...own, default: seatProcess, __esModule: true });
	const children = seatChildProcess(seatProcess);
	const modules = new Map<string, unknown>([
		["child_process", children],
		["node:child_process", children],
		["process", processModule],
		["node:process", processModule],
	]);
	/** Helpers in `.mjs` files. Node would share one copy, with the host's process, between all seats. */
	const helpers = new Map<string, Promise<unknown>>();
	const importHelper = (jiti: Jiti, id: string): Promise<unknown> | undefined => {
		const file = id.endsWith(".mjs") ? jiti.resolve(id) : undefined;
		if (!file || file.includes(`${sep}node_modules${sep}`)) return undefined;
		let loaded = helpers.get(file);
		if (!loaded) {
			const options = { filename: file, async: true, forceTranspile: true };
			loaded = Promise.resolve(jiti.evalModule(readFileSync(file, "utf8"), options));
			helpers.set(file, loaded);
		}
		return loaded;
	};
	return {
		process: seatProcess,
		importFor: (jiti, own) => async (id, options) =>
			modules.get(id) ?? (await importHelper(jiti, id)) ?? own(id, options),
		requireFor: (jiti) =>
			new Proxy(jiti, {
				apply: (target, receiver, args: [string]) => modules.get(args[0]) ?? Reflect.apply(target, receiver, args),
			}),
	};
}
