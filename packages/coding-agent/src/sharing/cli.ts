/**
 * `pi sharing`: the door to the bundled sharing tools.
 *
 * Each command starts one bundled program with the remaining arguments as they are, on the standard streams
 * of this process, and ends with that program's exit code. Nothing goes through a shell. Pi loads this module
 * only for `pi sharing`, and the module loads none of the agent.
 */
import { type StdioOptions, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { resolveSharingAsset, sharingAssetsDir, sharingNode, sharingPython } from "./asset-paths.ts";

export interface SharingCommandOptions {
	/** How the standard streams of the started program are connected. Default: those of this process. */
	stdio?: StdioOptions;
}

/** Runs `pi sharing <args>`. Resolves to the tool's exit code, 0 for help, 2 for a command that does not exist. */
export async function runSharingCommand(args: string[], options: SharingCommandOptions = {}): Promise<number> {
	const [command, ...rest] = args;
	if (command === undefined || command === "help" || command === "--help" || command === "-h") {
		process.stdout.write(USAGE);
		return 0;
	}
	if (command === "doctor") return doctor(rest.includes("--json"));
	const tool = toolFor(command, rest);
	if (tool === undefined) {
		process.stderr.write(`pi sharing: unknown command "${args.join(" ")}"\n${USAGE}`);
		return 2;
	}
	return runTool(tool, options.stdio ?? "inherit");
}

const USAGE = `usage: pi sharing <command> [arguments of the tool...]

  doctor [--json]              check Node, Python and the bundled tools
  meter ...                    shared_meter.py: private and shared memory per process (read-only)
  artifact ...                 ashare: one store of build results for many workspaces
  broker daemon ...            cmdbd.py: the daemon that runs a read-only command once for all callers
  broker ...                   cmdb.py: run, status, stop, classify, treehash
  req-cache ...                req_cache.py: a local proxy that shares identical model requests
  trial ...                    sharing-trial.py: design and analyze a trial of a sharing change
  boot dir ROOT TREE...        cache_dir.py: the compile cache directory for the code in the trees
  uplink ...                   uplink.mjs: one upstream connection for many seats
  uplink seat|mock ...         seat.mjs, mock_upstream.mjs: a simulated seat, an upstream to try it against
  help                         this text

Every tool prints its own usage. See docs/sharing.md.
`;

/** One bundled program to start: the interpreter, its options, and the program with its arguments. */
interface Tool {
	interpreter: "python" | "node";
	options: string[];
	asset: string;
	args: string[];
}

/** `-I`: a Python tool sees neither the environment's Python variables nor the user's site directory. */
function python(asset: string, args: string[], options: string[] = ["-I"]): Tool {
	return { interpreter: "python", options, asset, args };
}

function node(asset: string, args: string[]): Tool {
	return { interpreter: "node", options: [], asset, args };
}

function toolFor(command: string, rest: string[]): Tool | undefined {
	switch (command) {
		case "meter":
			return python("shared_meter/shared_meter.py", rest);
		case "artifact":
			return python("artifact-share/ashare", rest);
		case "broker":
			// The client runs on every call and starts without the site module, as its own notes ask.
			return rest[0] === "daemon"
				? python("cmd-broker/cmdbd.py", rest.slice(1))
				: python("cmd-broker/cmdb.py", rest, ["-I", "-S"]);
		case "req-cache":
			return python("req-cache/req_cache.py", rest);
		case "trial":
			return python("sharing-trial.py", rest);
		case "boot":
			return rest[0] === "dir" ? python("shared-boot/cache_dir.py", rest.slice(1)) : undefined;
		case "uplink":
			if (rest[0] === "seat") return node("uplink/seat.mjs", rest.slice(1));
			if (rest[0] === "mock") return node("uplink/mock_upstream.mjs", rest.slice(1));
			return node("uplink/uplink.mjs", rest);
		default:
			return undefined;
	}
}

/** Starts the tool, passes SIGINT and SIGTERM on to it, and resolves to its exit code. */
function runTool(tool: Tool, stdio: StdioOptions): Promise<number> {
	const script = resolveSharingAsset(tool.asset);
	if (!existsSync(script)) {
		process.stderr.write(`pi sharing: ${script} is missing; run "pi sharing doctor"\n`);
		return Promise.resolve(1);
	}
	const interpreter = tool.interpreter === "python" ? sharingPython() : sharingNode();
	return new Promise((resolve) => {
		const child = spawn(interpreter, [...tool.options, script, ...tool.args], { stdio });
		const onInterrupt = () => {
			// A terminal has sent its interrupt to the tool already: both are in its foreground process group.
			if (!inForegroundOfTerminal()) child.kill("SIGINT");
		};
		const onTerminate = () => {
			child.kill("SIGTERM");
		};
		process.on("SIGINT", onInterrupt);
		process.on("SIGTERM", onTerminate);
		const done = (code: number) => {
			process.off("SIGINT", onInterrupt);
			process.off("SIGTERM", onTerminate);
			resolve(code);
		};
		child.once("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") {
				const hint = tool.interpreter === "python" ? "; install Python 3 or set PI_SHARING_PYTHON" : "";
				process.stderr.write(`pi sharing: ${interpreter} was not found${hint}\n`);
				done(127);
			} else {
				process.stderr.write(`pi sharing: ${interpreter} could not be started: ${error.message}\n`);
				done(126);
			}
		});
		// A tool that a signal ended has no exit code: 128 plus the number of the signal, as a shell reports it.
		child.once("exit", (code, signal) => done(code ?? 128 + (signal ? constants.signals[signal] : 0)));
	});
}

/**
 * Whether this process is in the foreground process group of its terminal (Linux: fields 5 and 8 of
 * `/proc/self/stat`). An interrupt typed there reaches every process of that group by itself. Where that
 * cannot be told, the answer is no and the interrupt is passed on.
 */
function inForegroundOfTerminal(): boolean {
	try {
		const stat = readFileSync("/proc/self/stat", "utf8");
		// The fields after the command name, which is in parentheses and may hold spaces: state, ppid, pgrp,
		// session, tty_nr, tpgid.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return fields[2] === fields[5];
	} catch {
		return false;
	}
}

/** The bundled programs that `doctor` looks for, by the name it reports them under. */
const DOCTOR_ASSETS: Record<string, string> = {
	"shared_meter.py": "shared_meter/shared_meter.py",
	"artifact_share.py": "artifact-share/artifact_share.py",
	"cmdbd.py": "cmd-broker/cmdbd.py",
	"req_cache.py": "req-cache/req_cache.py",
	"sharing-trial.py": "sharing-trial.py",
	"uplink.mjs": "uplink/uplink.mjs",
	"preload.mjs": "shared-boot/preload.mjs",
};

const DOCTOR_VARIABLES = ["PI_SHARED_FETCH", "PI_SHARED_TEXT_ARENA", "PI_SHARED_HOST_PACKAGE"] as const;

/** Reports what the sharing tools need. Exit code 1 only when a bundled program is missing. */
function doctor(json: boolean): number {
	const command = sharingPython();
	const probe = spawnSync(command, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	// Python 3 prints its version on standard output; a failed start leaves both streams empty.
	const version = probe.status === 0 ? `${probe.stdout}${probe.stderr}`.trim().replace(/^Python /, "") : null;
	const assets = Object.fromEntries(
		Object.entries(DOCTOR_ASSETS).map(([name, asset]) => [name, existsSync(resolveSharingAsset(asset))]),
	);
	const report = {
		node: process.version,
		python: { command, available: version !== null, version },
		assetsDir: sharingAssetsDir(),
		assets,
		assetsOk: Object.values(assets).every(Boolean),
		env: Object.fromEntries(DOCTOR_VARIABLES.map((name) => [name, process.env[name] ?? null])),
	};
	if (json) {
		process.stdout.write(`${JSON.stringify(report)}\n`);
	} else {
		const found = version === null ? "not found (install Python 3 or set PI_SHARING_PYTHON)" : version;
		const rows: [string, string][] = [
			["node", report.node],
			["python", `${command} ${found}`],
			["assets", report.assetsDir],
			...Object.entries(assets).map(([name, present]): [string, string] => [name, present ? "ok" : "MISSING"]),
			...DOCTOR_VARIABLES.map((name): [string, string] => [name, process.env[name] ?? "(not set)"]),
		];
		process.stdout.write(rows.map(([name, value]) => `${name.padEnd(24)}${value}\n`).join(""));
	}
	return report.assetsOk ? 0 : 1;
}
