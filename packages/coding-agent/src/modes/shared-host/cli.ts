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
import { closeSync, existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "../../config.ts";
import { assertSocketPathSafe, openHostLog, prepareHostDirectory } from "../../core/trusted-directory.ts";
import { SHARED_HOST_PROTOCOL } from "./protocol.ts";
import { defaultScratchParentPath, renderScratchReport, scratchReport } from "./scratch-report.ts";

const USAGE =
	"usage: pi shared-host --sessions <dir> --authority <module> [--socket-dir <dir>] [--scratch-dir <dir>] [--agent-dir <dir>] [--extensions launcher|builtin] [--extension <path>]... [--unload-after <seconds>] [--max-loaded <sessions>] [--faux]\n" +
	"       pi --shared-host <socket> --session <file> [--model <provider/model[:thinking]>]";
const START_TIMEOUT_MS = 30_000;

function flag(args: readonly string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index >= 0 && index + 1 < args.length) return args[index + 1];
	const prefix = `${name}=`;
	const inline = args.find((arg) => arg.startsWith(prefix));
	return inline ? inline.slice(prefix.length) : undefined;
}

/** How long one probe waits for the reply before it counts as "not a host". Every awaited probe uses it, so the start loop below is a real bound. */
export const PROBE_TIMEOUT_MS = 3000;

function isHandshake(line: string): boolean {
	try {
		const reply = JSON.parse(line) as { protocol?: unknown };
		return typeof reply === "object" && reply !== null && reply.protocol === SHARED_HOST_PROTOCOL;
	} catch {
		return false;
	}
}

/**
 * Whether a shared host answers on this socket: true ONLY for a reply line that is JSON carrying the protocol token. A quiet peer (timeout), a
 * peer that sends something else, a peer that closes and an error are all "no". Settles within `timeoutMs` whatever the peer does.
 */
export function socketAnswers(socketPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
	return new Promise((resolve) => {
		const client = connect(socketPath);
		let received = "";
		let settled = false;
		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			client.destroy();
			resolve(ok);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		client.once("connect", () => client.end("status\n"));
		client.on("data", (chunk) => {
			received += chunk.toString("utf8");
			if (received.length > 65_536) return done(false);
			const newline = received.indexOf("\n");
			if (newline >= 0) done(isHandshake(received.slice(0, newline)));
		});
		client.once("end", () => done(isHandshake(received.trim())));
		client.once("close", () => done(false));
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
	// Validate FIRST: nothing below (a probe, a log, a spawn) touches a directory that has not been checked.
	let socketDir: string;
	try {
		socketDir = prepareHostDirectory(flag(args, "--socket-dir"), process.env.XDG_RUNTIME_DIR, "pi-shared-host");
	} catch (error) {
		err(`pi shared-host: ${(error as Error).message}`);
		return 64;
	}
	const socketPath = join(socketDir, "host.sock");
	const logPath = join(socketDir, "host.log");
	let log: number;
	try {
		assertSocketPathSafe(socketPath);
		if (await socketAnswers(socketPath)) {
			out(`pi shared-host: already served ${socketPath}`);
			return 0;
		}
		log = openHostLog(logPath);
	} catch (error) {
		err(`pi shared-host: ${(error as Error).message}`);
		return 64;
	}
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

function scratchReportCommand(
	args: readonly string[],
	out: (line: string) => void,
	err: (line: string) => void,
): number {
	if (args.includes("--help") || args.includes("-h")) {
		out("usage: pi shared-host scratch-report [--scratch-dir DIR] [--json] [--cursor TOKEN|-]");
		return 0;
	}
	const parent = flag(args, "--scratch-dir") ?? defaultScratchParentPath();
	if (!parent) {
		err("pi shared-host scratch-report: needs --scratch-dir or a state home ($XDG_STATE_HOME or $HOME)");
		return 64;
	}
	try {
		const cursor = flag(args, "--cursor");
		if (args.includes("--cursor") && cursor === undefined) throw new Error("--cursor requires a token");
		const report = scratchReport(parent, { cursor: cursor === "-" ? readFileSync(0, "utf8").trim() : cursor });
		out(args.includes("--json") ? JSON.stringify(report) : renderScratchReport(report));
		return 0;
	} catch (error) {
		err(`pi shared-host scratch-report: ${(error as Error).message}`);
		return 64;
	}
}

export async function runSharedHostCommand(args: readonly string[]): Promise<number> {
	if (args[0] === "shared-host" && args[1] === "scratch-report")
		return scratchReportCommand(
			args.slice(2),
			(line) => console.log(line),
			(line) => console.error(line),
		);
	if (args[0] === "shared-host")
		return startHost(
			args.slice(1),
			(line) => console.log(line),
			(line) => console.error(line),
		);
	return runRelay(args);
}
