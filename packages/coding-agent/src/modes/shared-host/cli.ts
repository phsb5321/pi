/**
 * The two CLI doors of the shared host. Pi loads this module only for `pi shared-host` and for
 * `pi --shared-host <socket> --session <file>`, and it imports none of the host: the host runs in its
 * own process (the `shared-pilot-host` entry) and the pane runs the C relay. A standalone pi never
 * loads the host code.
 *
 * `pi shared-host [--sessions <dir>] [--socket-dir <dir>] ...` starts the host detached and returns
 * once its socket answers a status call. A socket that is already served is left alone (exit 0).
 *
 * `pi --shared-host <socket> --session <file> [--model <m>]` runs the relay on the terminal this
 * process has and exits with the relay's code (77 when the host refuses the seat). The fleet launcher
 * runs the relay directly, so a pane holds no Node process; this door is the portable path.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "../../config.ts";
import { prepareHostDirectory } from "../../core/trusted-directory.ts";

const USAGE =
	"usage: pi shared-host --sessions <dir> --authority <module> [--socket-dir <dir>] [--agent-dir <dir>] [--extensions launcher|builtin] [--extension <path>]... [--faux]\n" +
	"       pi --shared-host <socket> --session <file> [--model <provider/model[:thinking]>]";
const START_TIMEOUT_MS = 30_000;

function flag(args: readonly string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index >= 0 && index + 1 < args.length) return args[index + 1];
	const prefix = `${name}=`;
	const inline = args.find((arg) => arg.startsWith(prefix));
	return inline ? inline.slice(prefix.length) : undefined;
}

/** Whether a host answers on this socket. */
export function socketAnswers(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const client = connect(socketPath);
		const done = (ok: boolean) => {
			client.destroy();
			resolve(ok);
		};
		client.once("connect", () => client.end("status\n"));
		client.once("data", () => done(true));
		client.once("error", () => done(false));
	});
}

function hostEntry(): string {
	const built = join(getPackageDir(), "dist", "shared-pilot-host.js");
	return existsSync(built) ? built : join(getPackageDir(), "src", "shared-pilot-host.ts");
}

function relayPath(): string {
	return join(getPackageDir(), "dist", "relay", "pi-relay");
}

async function startHost(
	args: readonly string[],
	out: (line: string) => void,
	err: (line: string) => void,
): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		out(USAGE);
		return 0;
	}
	if (!flag(args, "--sessions")) {
		err(`pi shared-host: --sessions <dir> is required\n${USAGE}`);
		return 64;
	}
	const authority = flag(args, "--authority");
	if (!authority) {
		err(`pi shared-host: --authority <module> is required; this host mints no provider admission\n${USAGE}`);
		return 64;
	}
	const socketDir =
		flag(args, "--socket-dir") ??
		(process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "pi-shared-host") : undefined);
	if (!socketDir) {
		err("pi shared-host: needs --socket-dir or XDG_RUNTIME_DIR");
		return 64;
	}
	const socketPath = join(socketDir, "host.sock");
	if (await socketAnswers(socketPath)) {
		out(`pi shared-host: already served ${socketPath}`);
		return 0;
	}
	// Never create or chmod a custom directory (or its parents): it must already be a trusted one, else nothing starts.
	try {
		prepareHostDirectory(flag(args, "--socket-dir"), process.env.XDG_RUNTIME_DIR, "pi-shared-host");
	} catch (error) {
		err(`pi shared-host: ${(error as Error).message}`);
		return 64;
	}
	const logPath = join(socketDir, "host.log");
	const log = openSync(logPath, "a", 0o600);
	// The owner's module is preloaded: it imports this package's configurePilotHostAuthority and
	// configures it before the host entry runs. The host never loads an authority module itself.
	const preload = pathToFileURL(resolve(authority)).href;
	const child = spawn(process.execPath, ["--import", preload, hostEntry(), ...args], {
		detached: true,
		stdio: ["ignore", log, log],
	});
	closeSync(log);
	child.unref();
	let exited: number | null | undefined;
	child.on("exit", (code) => {
		exited = code;
	});
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline && exited === undefined) {
		if (await socketAnswers(socketPath)) {
			out(`pi shared-host: listening ${socketPath}`);
			return 0;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (exited !== undefined) err(`pi shared-host: the host exited ${exited} before it listened; see ${logPath}`);
	else err(`pi shared-host: no answer on ${socketPath} after ${START_TIMEOUT_MS} ms; see ${logPath}`);
	return 70;
}

function runRelay(args: readonly string[]): number {
	const socketPath = flag(args, "--shared-host");
	const sessionFile = flag(args, "--session");
	const model = flag(args, "--model") ?? flag(args, "-m");
	if (!socketPath || !sessionFile) {
		console.error(USAGE);
		return 64;
	}
	const relay = relayPath();
	if (!existsSync(relay)) {
		console.error(`pi --shared-host: ${relay} is not built; run the package build`);
		return 70;
	}
	const run = spawnSync(
		relay,
		["open", socketPath, sessionFile, ...(model ? ["--model", model] : []), "--wait", "30000"],
		{
			stdio: "inherit",
		},
	);
	return run.status ?? 70;
}

export async function runSharedHostCommand(args: readonly string[]): Promise<number> {
	if (args[0] === "shared-host")
		return startHost(
			args.slice(1),
			(line) => console.log(line),
			(line) => console.error(line),
		);
	return runRelay(args);
}
