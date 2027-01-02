/** Formatter runner: binary resolution, file containment, exec + restore guarantee. */

import { execFile as execFileCb } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { BuiltinFormatter } from "./presets.ts";
import { BUILTIN_FORMATTERS, DEFAULT_FORMATTER_ORDER } from "./presets.ts";

const execFile = promisify(execFileCb);

export function findFormatterForFile(
	filePath: string,
	presets: readonly BuiltinFormatter[],
	disabledIds?: readonly string[],
): BuiltinFormatter | undefined {
	const ext = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
	if (!ext || ext === filePath) return undefined;
	for (const preset of presets) {
		if (disabledIds?.includes(preset.id)) continue;
		if (preset.extensions.includes(ext)) return preset;
	}
	return undefined;
}

function isExecutableFile(fullPath: string): boolean {
	try {
		const st = statSync(fullPath);
		if (!st.isFile()) return false;
		accessSync(fullPath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function resolveBinary(name: string, cwd: string, envPath?: string): string | undefined {
	const localBin = join(cwd, "node_modules", ".bin", name);
	if (isExecutableFile(localBin)) return localBin;

	const searchPath = envPath ?? process.env.PATH ?? "";
	for (const dir of searchPath.split(sep === "\\" ? ";" : ":")) {
		if (!dir) continue;
		const resolved = dir === "." ? join(cwd, name) : join(dir, name);
		if (isExecutableFile(resolved)) return resolved;
	}
	return undefined;
}

export interface FormatFileResult {
	ran: boolean;
	formatter?: string;
	ok: boolean;
	changed: boolean;
	message: string;
	skippedReason?: string;
}

export async function formatFile(
	filePath: string,
	opts: {
		presets?: readonly BuiltinFormatter[];
		cwd?: string;
		timeoutMs?: number;
		env?: NodeJS.ProcessEnv;
		disabledIds?: readonly string[];
	},
): Promise<FormatFileResult> {
	const cwd = opts.cwd ?? process.cwd();

	let cwdReal: string;
	try {
		cwdReal = realpathSync(cwd);
	} catch {
		return { ran: false, ok: false, changed: false, message: `cwd not found: ${cwd}` };
	}

	// Reject symlinks before realpath resolution
	try {
		const lst = lstatSync(filePath);
		if (lst.isSymbolicLink()) {
			return {
				ran: false,
				ok: true,
				changed: false,
				skippedReason: "symlink skipped",
				message: `symlink skipped: ${filePath}`,
			};
		}
	} catch {
		return {
			ran: false,
			ok: true,
			changed: false,
			skippedReason: "file not found",
			message: `file not found: ${filePath}`,
		};
	}

	let fileReal: string;
	try {
		fileReal = realpathSync(filePath);
	} catch {
		return {
			ran: false,
			ok: true,
			changed: false,
			skippedReason: "file not found",
			message: `file not found: ${filePath}`,
		};
	}

	// Containment check
	if (fileReal !== cwdReal && !fileReal.startsWith(cwdReal + sep)) {
		return {
			ran: false,
			ok: true,
			changed: false,
			skippedReason: "outside cwd",
			message: `skipped (outside cwd): ${filePath}`,
		};
	}

	try {
		const st = statSync(fileReal);
		if (!st.isFile()) {
			return {
				ran: false,
				ok: true,
				changed: false,
				skippedReason: "not a regular file",
				message: `not a regular file: ${filePath}`,
			};
		}
	} catch {
		return {
			ran: false,
			ok: true,
			changed: false,
			skippedReason: "file not found",
			message: `file not found: ${filePath}`,
		};
	}

	// Build ordered preset list: custom first, then defaults
	const customPresets = opts.presets ?? [];
	const orderedDefaults = DEFAULT_FORMATTER_ORDER.map((id) => BUILTIN_FORMATTERS.find((f) => f.id === id)).filter(
		(f): f is BuiltinFormatter => f !== undefined,
	);
	const allPresets = [...customPresets, ...orderedDefaults];

	const relPath = relative(cwdReal, fileReal);
	const formatter = findFormatterForFile(relPath, allPresets, opts.disabledIds);
	if (!formatter) {
		return {
			ran: false,
			ok: true,
			changed: false,
			skippedReason: "no formatter for extension",
			message: `no formatter for: ${relPath}`,
		};
	}

	const bin = resolveBinary(formatter.command(fileReal)[0], cwdReal, opts.env?.PATH);
	if (!bin) {
		return {
			ran: false,
			ok: true,
			changed: false,
			formatter: formatter.id,
			skippedReason: "formatter binary not installed",
			message: `formatter binary not installed: ${formatter.id}`,
		};
	}

	const argv = formatter.command(fileReal);
	const beforeBuf = readFileSync(fileReal);

	let code = 0;
	let stderrOut = "";
	let stdoutOut = "";
	let execError: Error | undefined;

	try {
		const result = await execFile(bin, argv.slice(1), {
			cwd: cwdReal,
			env: opts.env ?? process.env,
			timeout: opts.timeoutMs ?? 5000,
			killSignal: "SIGKILL",
			maxBuffer: 4 * 1024 * 1024,
			shell: false,
		});
		stdoutOut = result.stdout ?? "";
		stderrOut = result.stderr ?? "";
	} catch (err: unknown) {
		execError = err as Error;
		const e = err as { code?: number; killed?: boolean; stderr?: string; stdout?: string };
		code = typeof e.code === "number" ? e.code : 1;
		stderrOut = e.stderr ?? "";
		stdoutOut = e.stdout ?? "";
	}

	const afterBuf = readFileSync(fileReal);

	if (execError || code !== 0) {
		if (!beforeBuf.equals(afterBuf)) {
			writeFileSync(fileReal, beforeBuf);
		}
		const diagnostic = (stderrOut + stdoutOut).slice(0, 200);
		return {
			ran: true,
			ok: false,
			changed: false,
			formatter: formatter.id,
			message: `${formatter.id} exited ${code}: ${diagnostic}`,
		};
	}

	const changed = !beforeBuf.equals(afterBuf);
	return {
		ran: true,
		ok: true,
		changed,
		formatter: formatter.id,
		message: changed ? `formatted ${relPath} with ${formatter.id}` : `${formatter.id}: no changes for ${relPath}`,
	};
}
