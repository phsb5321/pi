import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { BashOperations } from "./bash.ts";

export type BashSandboxMode = "off" | "bwrap";

export function resolveBashSandboxMode(
	option?: BashSandboxMode,
	env: Readonly<NodeJS.ProcessEnv> = process.env,
): BashSandboxMode {
	const requested = option ?? env.PI_BASH_SANDBOX;
	return requested === "bwrap" && process.platform === "linux" ? "bwrap" : "off";
}

export function findBwrapBinary(env: Readonly<NodeJS.ProcessEnv> = process.env): string | undefined {
	for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
		const candidate = join(dir, "bwrap");
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Wrap an inner BashOperations so each command runs inside a bubblewrap mount+network namespace:
 * - `--unshare-all` isolates network, IPC, mount and user namespaces (no outbound network).
 * - `--clearenv` drops ambient secrets/auth variables; only PATH, HOME=/tmp, TMPDIR=/tmp, LANG survive.
 * - `/nix/store` and `/run/current-system/sw` (when present) and `/usr`, `/bin`, `/lib`, `/lib64` are read-only.
 * - `/home` is an empty tmpfs; `/tmp` is a private tmpfs; only `cwd` is mounted read-write at its real path.
 * Delegates process lifecycle, timeouts and cancellation to `inner`.
 */
export function wrapBashOperationsInBwrap(
	inner: BashOperations,
	options?: { bwrapPath?: string; env?: Readonly<NodeJS.ProcessEnv> },
): BashOperations {
	const bwrapBin = options?.bwrapPath ?? findBwrapBinary(options?.env);
	if (!bwrapBin) {
		throw new Error(
			"bashSandbox=bwrap was requested but bubblewrap (`bwrap`) was not found on PATH. Install bubblewrap or disable PI_BASH_SANDBOX.",
		);
	}
	const readOnlyBinds: string[] = [];
	for (const p of ["/nix/store", "/run/current-system/sw", "/usr", "/bin", "/lib", "/lib64"]) {
		if (existsSync(p)) readOnlyBinds.push("--ro-bind", p, p);
	}

	return {
		async exec(command, cwd, opts) {
			const bwrapArgs = [
				"--unshare-all",
				"--die-with-parent",
				"--new-session",
				"--clearenv",
				...readOnlyBinds,
				"--tmpfs",
				"/tmp",
				"--dev",
				"/dev",
				"--proc",
				"/proc",
				"--tmpfs",
				"/home",
				"--setenv",
				"PATH",
				"/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin",
				"--setenv",
				"HOME",
				"/tmp",
				"--setenv",
				"TMPDIR",
				"/tmp",
				"--setenv",
				"LANG",
				"C.UTF-8",
				"--bind",
				cwd,
				cwd,
				"--chdir",
				cwd,
				"--",
				"/bin/sh",
				"-c",
				command,
			];
			const quoted = [bwrapBin, ...bwrapArgs].map(shellQuote).join(" ");
			return inner.exec(quoted, cwd, opts);
		},
	};
}
