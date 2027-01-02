/**
 * Opt-in `env-doctor` extension: checks project toolchain availability without side effects.
 * Enable with --env-doctor and activate check_project_env via --tools check_project_env.
 */

import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { execCommand } from "../../core/exec.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import {
	type DoctorCheck,
	type DoctorSummary,
	detectProjectStack,
	evaluateEnvironment,
	PROBE_FILES,
	requiredCommands,
	type StackId,
	summarizeDoctor,
} from "./detect.ts";

export interface ExecOutput {
	stdout: string;
	stderr?: string;
	code: number;
}

export interface EnvDoctorDeps {
	exists(path: string): Promise<boolean> | boolean;
	readFile(path: string): Promise<string> | string;
	exec(command: string, args: string[]): Promise<ExecOutput>;
}

export interface EnvDoctorOptions {
	/** Injected dependencies (tests supply offline fakes). Defaults to local fs and pi exec. */
	deps?: Partial<EnvDoctorDeps>;
	/** Override working directory for manifest probing. */
	cwd?: string;
}

export interface EnvDoctorReport {
	stack: StackId[];
	checks: DoctorCheck[];
	summary: DoctorSummary;
}

function defaultDeps(cwd: string): EnvDoctorDeps {
	return {
		exists: async (path) => {
			try {
				await access(path);
				return true;
			} catch {
				return false;
			}
		},
		readFile: (path) => readFile(path, "utf8"),
		exec: async (command, args) => {
			const result = await execCommand(command, args, cwd, { timeout: 10_000 });
			return { stdout: result.stdout, stderr: result.stderr, code: result.code };
		},
	};
}

/** Run the full probe using injected dependencies and pure evaluation helpers. */
export async function runEnvDoctor(cwd: string, deps: EnvDoctorDeps): Promise<EnvDoctorReport> {
	const present: string[] = [];
	const manifests: Record<string, string> = {};
	for (const file of PROBE_FILES) {
		const fullPath = join(cwd, file);
		if (await deps.exists(fullPath)) {
			present.push(file);
			if (file.endsWith(".json") || file.endsWith(".toml") || file.endsWith(".nix")) {
				try {
					manifests[file] = String(await deps.readFile(fullPath));
				} catch {
					// Unreadable optional manifest: detection still uses file names.
				}
			}
		}
	}
	const stack = detectProjectStack(present, manifests);
	const availableCommands: Record<string, boolean> = {};
	const versions: Record<string, string> = {};
	for (const spec of requiredCommands(stack)) {
		try {
			const result = await deps.exec(spec.command, ["--version"]);
			availableCommands[spec.command] = result.code === 0;
			if (result.code === 0)
				versions[spec.command] = (result.stdout || result.stderr || "").trim().split("\n")[0] ?? "";
		} catch {
			availableCommands[spec.command] = false;
		}
	}
	const checks = evaluateEnvironment(stack, availableCommands, versions);
	return { stack, checks, summary: summarizeDoctor(checks) };
}

export function createEnvDoctorExtension(options: EnvDoctorOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.registerFlag("env-doctor", {
			description: "Opt in to the env-doctor project toolchain checks",
			type: "boolean",
		});

		const buildDeps = (cwd: string): EnvDoctorDeps => ({ ...defaultDeps(cwd), ...options.deps });

		pi.registerTool({
			name: "check_project_env",
			label: "Check Project Environment",
			description: "Detect the project stack and verify required toolchain commands are installed.",
			parameters: Type.Object({
				cwd: Type.Optional(Type.String({ description: "Directory to inspect; defaults to session cwd" })),
			}),
			defaultActive: false,
			async execute(_toolCallId, params) {
				const cwd = params.cwd ?? options.cwd ?? pi.getCwd();
				const report = await runEnvDoctor(cwd, buildDeps(cwd));
				return {
					content: [{ type: "text" as const, text: report.summary.text }],
					details: { stack: report.stack, checks: report.checks, ok: report.summary.ok },
				};
			},
		});

		pi.registerCommand("env-doctor", {
			description: "Diagnose project toolchain availability",
			async handler(_args, ctx) {
				const cwd = options.cwd ?? ctx.cwd ?? pi.getCwd();
				const report = await runEnvDoctor(cwd, buildDeps(cwd));
				ctx.ui.notify(report.summary.text, report.summary.ok ? "info" : "warning");
			},
		});

		pi.on?.("session_before_unload", () => {
			if (pi.getFlag("env-doctor") !== true) return;
			return undefined;
		});
	};
}

export { detectProjectStack, evaluateEnvironment, summarizeDoctor, type DoctorCheck, type DoctorSummary, type StackId };
export default createEnvDoctorExtension();
