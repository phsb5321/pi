/**
 * Check-runner extension: opt-in `run_checks` tool and `/run-checks` command
 * for running a project's check/test command and reporting truncated output.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionFactory } from "../../core/extensions/types.ts";

export interface CheckExecResult {
	stdout?: string;
	stderr?: string;
	code?: number | null;
	exitCode?: number | null;
	signal?: string | null;
	killed?: boolean;
	timedOut?: boolean;
}

export interface CheckExecOptions {
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

export type CheckExec = (command: string, options: CheckExecOptions) => Promise<CheckExecResult>;

export interface CheckRunnerOptions {
	exec?: CheckExec;
}

export interface CheckResult {
	command: string;
	exitCode: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut: boolean;
}

interface PackageJsonLike {
	scripts?: Record<string, unknown> | null;
	packageManager?: string | null;
}

const MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MIN_TIMEOUT_SECONDS = 5;
const MAX_TIMEOUT_SECONDS = 600;

function text(t: string): TextContent {
	return { type: "text", text: t };
}

type PackageManager = "npm" | "pnpm" | "bun" | "yarn";

function packageManagerOf(pkgJson: PackageJsonLike | null | undefined): PackageManager {
	const pm = typeof pkgJson?.packageManager === "string" ? pkgJson.packageManager.split("@")[0] : "";
	return pm === "pnpm" || pm === "bun" || pm === "yarn" ? pm : "npm";
}

export function detectCheckCommand(
	pkgJson: PackageJsonLike | null | undefined,
	hasFile?: (name: string) => boolean,
): string | undefined {
	const pm = packageManagerOf(pkgJson);
	const scripts = pkgJson?.scripts ?? undefined;
	if (typeof scripts?.check === "string" && scripts.check.trim()) {
		if (pm === "pnpm") return "pnpm check";
		if (pm === "bun") return "bun run check";
		if (pm === "yarn") return "yarn check";
		return "npm run check";
	}
	if (typeof scripts?.test === "string" && scripts.test.trim()) {
		if (pm === "npm") return "npm test";
		if (pm === "bun") return "bun run test";
		return `${pm} test`;
	}
	if (hasFile?.("pyproject.toml")) return "python -m pytest -q";
	if (hasFile?.("Cargo.toml")) return "cargo test";
	if (hasFile?.("go.mod")) return "go test ./...";
	return undefined;
}

export function truncateTail(textValue: string, maxChars = 12000): string {
	if (maxChars <= 0) return "";
	if (textValue.length <= maxChars) return textValue;
	const marker = `[... truncated ${textValue.length - maxChars} chars ...]\n`;
	if (marker.length >= maxChars) return textValue.slice(-maxChars);
	return marker + textValue.slice(-(maxChars - marker.length));
}

export function formatCheckResult(r: CheckResult): { ok: boolean; text: string } {
	const ok = r.exitCode === 0 && !r.timedOut;
	const status = r.timedOut ? "timed out" : r.signal ? `signal ${r.signal}` : `exit ${r.exitCode ?? "unknown"}`;
	const lines = [`${ok ? "PASS" : "FAIL"}: ${r.command} (${status}, ${r.durationMs}ms)`];
	const stdout = truncateTail(r.stdout ?? "");
	const stderr = truncateTail(r.stderr ?? "");
	if (stdout) lines.push("--- stdout ---", stdout);
	if (stderr) lines.push("--- stderr ---", stderr);
	return { ok, text: lines.join("\n") };
}

function defaultExec(command: string, opts: CheckExecOptions): Promise<CheckExecResult> {
	return new Promise((resolve) => {
		try {
			execFile(
				"/bin/bash",
				["-c", command],
				{
					cwd: opts.cwd,
					timeout: opts.timeoutMs,
					maxBuffer: MAX_BUFFER,
					signal: opts.signal,
					killSignal: "SIGKILL",
				},
				(err, stdout, stderr) => {
					const e = err as
						| (Error & { code?: number | string | null; signal?: string | null; killed?: boolean })
						| null;
					const code = e && typeof e.code === "number" ? e.code : e ? 1 : 0;
					const timedOut = Boolean(e?.killed && !opts.signal?.aborted);
					resolve({
						stdout: String(stdout ?? ""),
						stderr: String(stderr ?? ""),
						code,
						signal: e?.signal ?? null,
						timedOut,
					});
				},
			);
		} catch (err) {
			resolve({ stdout: "", stderr: err instanceof Error ? err.message : String(err), code: 1, timedOut: false });
		}
	});
}

function clampTimeoutSeconds(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TIMEOUT_SECONDS;
	return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(value)));
}

function readPackageJson(cwd: string): PackageJsonLike | undefined {
	try {
		return JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as PackageJsonLike;
	} catch {
		return undefined;
	}
}

const RunChecksParams = Type.Object({
	command: Type.Optional(Type.String({ description: "Shell command to run (default: auto-detected project check)" })),
	timeoutSeconds: Type.Optional(Type.Number({ description: "Timeout in seconds, clamped to [5, 600] (default 120)" })),
});

export function createCheckRunnerExtension(options: CheckRunnerOptions = {}): ExtensionFactory {
	const runExec: CheckExec = options.exec ?? defaultExec;

	async function run(
		command: string | undefined,
		timeoutSeconds: number | undefined,
		ctx: { cwd: string },
		signal?: AbortSignal,
	) {
		const cwd = ctx.cwd;
		const effectiveCommand =
			command?.trim() || detectCheckCommand(readPackageJson(cwd), (name) => existsSync(join(cwd, name)));
		if (!effectiveCommand) {
			return { ok: false, text: "No check command specified and none could be detected in the current directory." };
		}
		const timeoutMs = clampTimeoutSeconds(timeoutSeconds) * 1000;
		const startedAt = Date.now();
		const raw = await runExec(effectiveCommand, { cwd, timeoutMs, signal });
		const durationMs = Date.now() - startedAt;
		const timedOut = Boolean(raw.timedOut || (raw.killed && (raw.code ?? raw.exitCode ?? 1) !== 0));
		const exitCode = raw.exitCode ?? raw.code ?? (timedOut ? null : 0);
		return formatCheckResult({
			command: effectiveCommand,
			exitCode,
			signal: raw.signal ?? null,
			stdout: raw.stdout ?? "",
			stderr: raw.stderr ?? "",
			durationMs,
			timedOut,
		});
	}

	return (pi) => {
		pi.on?.("session_before_unload", () => undefined);
		pi.registerTool({
			name: "run_checks",
			label: "Run checks",
			description: "Run the project's check/test command and return pass/fail with truncated stdout/stderr tails.",
			parameters: RunChecksParams,
			defaultActive: false,
			execute: async (_id, params, signal, _onUpdate, ctx) => {
				const result = await run(params.command, params.timeoutSeconds, ctx, signal);
				return {
					content: [text(result.text)],
					details: { ok: result.ok },
					...(result.ok ? {} : { isError: true }),
				};
			},
		});

		pi.registerCommand("run-checks", {
			description: "Run project checks: /run-checks [command]",
			handler: async (args, ctx) => {
				const result = await run(args.trim() || undefined, undefined, ctx);
				ctx.ui?.notify(result.text, result.ok ? "info" : "warning");
			},
		});
	};
}

export default createCheckRunnerExtension();
