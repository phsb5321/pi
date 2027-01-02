/**
 * Opt-in HTTP cassette extension (port of OpenCode's `@opencode/http-recorder`).
 *
 * Enables deterministic offline HTTP record/replay with automatic secret redaction.
 * The engine (`createCassetteFetch`) can be used directly as a fetch wrapper.
 *
 * CLI flags (all opt-in; Pi's model traffic is untouched by default):
 * - `--http-cassette-mode record|replay|auto|passthrough`
 * - `--http-cassette-dir <path>`
 * - `--http-cassette-name <name>` (default: `default`)
 * - `--http-cassette-install-global` (install the cassette fetch as `globalThis.fetch`; off by default)
 * Command: `/cassette-status` reports active mode, directory, cassette name, and recorded interaction count.
 */

import path from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { cassettePath, DEFAULT_RECORDINGS_DIR, hasCassetteSync, readCassetteSync } from "./cassette.ts";
import { createCassetteFetch } from "./fetch-wrapper.ts";
import type { CassetteFetchOptions, CassetteMetadata, CassetteMode, RedactOptions, RequestMatcher } from "./types.ts";

export * from "./cassette.ts";
export * from "./fetch-wrapper.ts";
export * from "./matching.ts";
export * from "./redact.ts";
export * from "./secrets.ts";
export type * from "./types.ts";

/** Options for `createHttpCassetteExtension`. */
export interface HttpCassetteExtensionOptions {
	readonly mode?: CassetteMode;
	readonly directory?: string;
	readonly cassetteName?: string;
	/** Set true to replace `globalThis.fetch` on session_start when mode is not passthrough. Default false. */
	readonly installGlobalFetch?: boolean;
	readonly fetch?: typeof fetch;
	readonly redact?: RedactOptions;
	readonly match?: RequestMatcher;
	readonly metadata?: CassetteMetadata;
}

const MODES: ReadonlySet<string> = new Set(["record", "replay", "auto", "passthrough"]);

function parseMode(value: string | undefined): CassetteMode {
	if (value && MODES.has(value)) return value as CassetteMode;
	return "passthrough";
}

/**
 * Installs a cassette fetch wrapper onto `target.fetch` and returns a restore function.
 * Useful for tests or harnesses that want global fetch interception explicitly.
 */
export function installCassetteFetch(options: CassetteFetchOptions & { target?: { fetch: typeof fetch } }): {
	fetch: typeof fetch;
	restore: () => void;
} {
	const target = options.target ?? globalThis;
	const previous = target.fetch;
	const wrapper = createCassetteFetch(options);
	target.fetch = wrapper;
	return {
		fetch: wrapper,
		restore: () => {
			target.fetch = previous;
		},
	};
}

/** Resolves effective settings from explicit options and CLI flags (flags win when set). */
function resolveSettings(options: HttpCassetteExtensionOptions, pi: ExtensionAPI) {
	const flagMode = pi.getFlag("http-cassette-mode");
	const flagDir = pi.getFlag("http-cassette-dir");
	const flagName = pi.getFlag("http-cassette-name");
	const flagInstall = pi.getFlag("http-cassette-install-global");
	return {
		mode: parseMode(typeof flagMode === "string" ? flagMode : options.mode),
		directory:
			(typeof flagDir === "string" && flagDir ? flagDir : undefined) ?? options.directory ?? DEFAULT_RECORDINGS_DIR,
		cassetteName:
			(typeof flagName === "string" && flagName ? flagName : undefined) ?? options.cassetteName ?? "default",
		installGlobal: flagInstall === true || options.installGlobalFetch === true,
	};
}

/** Creates the opt-in HTTP cassette extension factory. */
export function createHttpCassetteExtension(options: HttpCassetteExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("http-cassette-mode", {
			type: "string",
			description: "HTTP cassette mode: record, replay, auto, or passthrough",
		});
		pi.registerFlag("http-cassette-dir", {
			type: "string",
			description: "Directory where HTTP cassette JSON files are stored",
		});
		pi.registerFlag("http-cassette-name", {
			type: "string",
			description: "Cassette name (without .json) used by the HTTP cassette extension",
		});
		pi.registerFlag("http-cassette-install-global", {
			type: "boolean",
			description: "Replace globalThis.fetch with the HTTP cassette fetch wrapper (opt-in only)",
		});

		let restoreGlobal: (() => void) | undefined;

		const buildOptions = (settings: ReturnType<typeof resolveSettings>): CassetteFetchOptions => ({
			cassetteName: settings.cassetteName,
			mode: settings.mode,
			directory: settings.directory,
			redact: options.redact,
			match: options.match,
			metadata: options.metadata,
			fetch: options.fetch,
		});

		pi.registerCommand("cassette-status", {
			description: "Show HTTP cassette mode, directory, and recorded interaction count",
			handler: async (_args, ctx) => {
				const settings = resolveSettings(options, pi);
				const filePath = cassettePath(settings.cassetteName, settings.directory);
				let interactions = 0;
				let summary = "no cassette recorded yet";
				try {
					const cassette = readCassetteSync(filePath);
					interactions = cassette.interactions.length;
					summary = `${interactions} recorded interaction(s)`;
				} catch {
					// Keep summary as "no cassette recorded yet"
				}
				const message =
					`HTTP cassette: mode=${settings.mode}, dir=${path.resolve(settings.directory)}, ` +
					`name=${settings.cassetteName}, globalFetch=${restoreGlobal ? "installed" : "unchanged"} — ${summary}`;
				ctx.ui.notify(message, "info");
			},
		});

		pi.on("session_start", (_event, ctx) => {
			const settings = resolveSettings(options, pi);
			restoreGlobal?.();
			restoreGlobal = undefined;

			if (settings.installGlobal && settings.mode !== "passthrough") {
				const installed = installCassetteFetch({
					...buildOptions(settings),
					target: globalThis,
				});
				restoreGlobal = installed.restore;
			}

			if (settings.mode === "passthrough") return undefined;
			const filePath = cassettePath(settings.cassetteName, settings.directory);
			let recordedCount: number | undefined;
			if (hasCassetteSync(settings.cassetteName, { directory: settings.directory })) {
				try {
					recordedCount = readCassetteSync(filePath).interactions.length;
				} catch {
					recordedCount = undefined;
				}
			}
			pi.appendEntry("http-cassette", {
				mode: settings.mode,
				directory: path.resolve(settings.directory),
				cassetteName: settings.cassetteName,
				interactionCount: recordedCount,
			});
			ctx.ui.setStatus("http-cassette", `cassette:${settings.mode}`);
			return undefined;
		});

		pi.on?.("session_before_unload", () => {
			// Only hold the session when a non-passthrough global fetch wrapper is installed.
			if (restoreGlobal) return { cancel: true, reason: "HTTP cassette fetch wrapper is installed" };
			return undefined;
		});

		pi.on("session_shutdown", () => {
			restoreGlobal?.();
			restoreGlobal = undefined;
			return undefined;
		});
	};
}

export default createHttpCassetteExtension();
