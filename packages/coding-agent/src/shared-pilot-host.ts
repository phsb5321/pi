#!/usr/bin/env node
/**
 * Host process of the shared Pi pilot. `pi shared-host` starts it; nobody runs it by hand.
 *
 * One process, one Unix socket (`<socket dir>/host.sock`, default under $XDG_RUNTIME_DIR/pi-shared-host),
 * a lock file that names this process next to the socket, and one-use grant files in the same
 * owner-only directory. It serves until SIGTERM or SIGINT.
 *
 * The owner authority arrives as a preload: the owner's module imports this package's
 * `configurePilotHostAuthority` and configures it before this entry runs (`node --import <module>`).
 * This entry never loads an authority module itself, and it refuses to serve without one.
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "./config.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { endFailedSeat } from "./modes/shared-host/hosted-interface.ts";
import { getPilotHostAuthority, type PilotExtensionSet, startPilotHost } from "./modes/shared-host/pilot-host.ts";

const USAGE =
	"usage: shared-pilot-host --sessions <dir> [--socket-dir <dir>] [--scratch-dir <dir>] [--agent-dir <dir>] [--extensions launcher|builtin] [--extension <path>]... [--unload-after <seconds>] [--max-loaded <sessions>] [--faux]\n" +
	"  the owner authority must be configured by a preload: node --import <owner module> shared-pilot-host ...";

// The name of a standalone pi. Schedulers and out-of-memory policies that know pi by its process name must treat the
// process of many seats at least as well as the process of one.
process.title = APP_NAME;

async function main(argv: string[]): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			sessions: { type: "string" },
			"socket-dir": { type: "string" },
			"scratch-dir": { type: "string" },
			"agent-dir": { type: "string" },
			extensions: { type: "string", default: "launcher" },
			extension: { type: "string", multiple: true },
			// Accepted for the command line `pi shared-host` builds; the preload has already run.
			authority: { type: "string" },
			"unload-after": { type: "string" },
			"max-loaded": { type: "string" },
			"drain-seconds": { type: "string" },
			faux: { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	const whole = (name: "unload-after" | "max-loaded" | "drain-seconds", least: number): number | undefined => {
		const text = values[name];
		if (text === undefined) return undefined;
		if (!/^\d{1,9}$/.test(text) || Number(text) < least)
			throw new Error(`--${name} needs a whole number of at least ${least}`);
		return Number(text);
	};
	const unloadAfter = whole("unload-after", 0);
	const drain = whole("drain-seconds", 0);
	if (values.help) {
		console.log(USAGE);
		return 0;
	}
	if (!values.sessions) {
		console.error(USAGE);
		return 64;
	}
	const resolveSeatBinding = getPilotHostAuthority();
	if (!resolveSeatBinding) {
		console.error(
			"shared-pilot-host: no owner authority is configured; start it through `pi shared-host --authority <module>`, which preloads the owner's module",
		);
		return 64;
	}
	const extensions = values.extensions as PilotExtensionSet;
	if (extensions !== "launcher" && extensions !== "builtin") {
		console.error(`shared-pilot-host: unknown extension set "${values.extensions}"`);
		return 64;
	}
	const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
	// An error that nobody caught belongs to one seat, if it can be told which. Without that the host's state is unknown.
	process.on("uncaughtException", (error) => {
		if (endFailedSeat(error)) return;
		log(`uncaught exception: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
		process.exit(1);
	});
	const agentDir = resolve(values["agent-dir"] ?? getAgentDir());
	// Process-wide, as in main.ts: the user's proxy and idle timeout, and a dispatcher that a broken connection cannot crash.
	const settings = SettingsManager.create(process.cwd(), agentDir, { projectTrusted: false });
	applyHttpProxySettings(settings.getGlobalSettings().httpProxy);
	configureHttpDispatcher(settings.getHttpIdleTimeoutMs());
	const host = await startPilotHost({
		sessionsDir: resolve(values.sessions),
		socketDir: values["socket-dir"] ? resolve(values["socket-dir"]) : undefined,
		scratchDir: values["scratch-dir"] ? resolve(values["scratch-dir"]) : undefined,
		agentDir,
		extensions,
		extensionPaths: values.extension ?? [],
		unloadAfterMs: unloadAfter === undefined ? undefined : unloadAfter * 1000,
		maxLoaded: whole("max-loaded", 1),
		drainMs: drain === undefined ? undefined : drain * 1000,
		faux: values.faux,
		resolveSeatBinding,
		log,
	});
	log(`ready pid ${process.pid} socket ${host.socketPath}`);
	let stopping = false;
	let stopped = (): void => {};
	const stop = (signal: string) => {
		if (stopping) return;
		stopping = true;
		log(`stopping on ${signal}`);
		void host.close().then(
			() => stopped(),
			(error: unknown) => {
				console.error(`shared-pilot-host: close failed: ${error instanceof Error ? error.message : String(error)}`);
				process.exit(1);
			},
		);
	};
	process.on("SIGTERM", () => stop("SIGTERM"));
	process.on("SIGINT", () => stop("SIGINT"));
	// The host runs until a signal stops it; the exit code comes from the runner below.
	await new Promise<void>((resolve) => {
		stopped = resolve;
	});
	return 0;
}

void main(process.argv.slice(2)).then(
	(code) => {
		process.exit(code);
	},
	(error: unknown) => {
		console.error(`shared-pilot-host: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	},
);
