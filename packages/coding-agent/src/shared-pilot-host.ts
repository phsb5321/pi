#!/usr/bin/env node
/**
 * Host process of the shared Pi pilot. `pi shared-host` starts it; nobody runs it by hand.
 *
 * One process, one Unix socket (`<socket dir>/host.sock`, default under $XDG_RUNTIME_DIR/pi-shared-host),
 * a lock file that names this process next to the socket, and one-use grant files in the same
 * owner-only directory. It serves until SIGTERM or SIGINT.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { SharedProviderAuthority } from "./core/model-runtime.ts";
import { type PilotExtensionSet, startPilotHost } from "./modes/shared-host/pilot-host.ts";

const USAGE =
	"usage: shared-pilot-host --sessions <dir> --authority <module> [--socket-dir <dir>] [--agent-dir <dir>] [--extensions launcher|builtin] [--extension <path>]... [--faux]\n" +
	"  --authority <module>  the owner's module exporting authorizeProviderInvocation(invocation): boolean";

async function main(argv: string[]): Promise<number> {
	const { values } = parseArgs({
		args: argv,
		options: {
			sessions: { type: "string" },
			"socket-dir": { type: "string" },
			"agent-dir": { type: "string" },
			extensions: { type: "string", default: "launcher" },
			extension: { type: "string", multiple: true },
			authority: { type: "string" },
			faux: { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(USAGE);
		return 0;
	}
	if (!values.sessions) {
		console.error(USAGE);
		return 64;
	}
	if (!values.authority) {
		console.error("shared-pilot-host: --authority <module> is required; this host mints no provider admission");
		return 64;
	}
	const extensions = values.extensions as PilotExtensionSet;
	if (extensions !== "launcher" && extensions !== "builtin") {
		console.error(`shared-pilot-host: unknown extension set "${values.extensions}"`);
		return 64;
	}
	const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
	// The owner's authority, named by the owner. The pilot neither defaults nor invents one.
	const authorityModule = (await import(pathToFileURL(resolve(values.authority)).href)) as {
		authorizeProviderInvocation?: SharedProviderAuthority;
	};
	const authorizeProviderInvocation = authorityModule.authorizeProviderInvocation;
	if (typeof authorizeProviderInvocation !== "function") {
		console.error(`shared-pilot-host: ${values.authority} exports no authorizeProviderInvocation function`);
		return 64;
	}
	const host = await startPilotHost({
		sessionsDir: resolve(values.sessions),
		socketDir: values["socket-dir"] ? resolve(values["socket-dir"]) : undefined,
		agentDir: values["agent-dir"] ? resolve(values["agent-dir"]) : undefined,
		extensions,
		extensionPaths: values.extension ?? [],
		faux: values.faux,
		authorizeProviderInvocation,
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
