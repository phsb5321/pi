/**
 * Resolve configuration values that may be shell commands, environment variables, or literals.
 * Used by auth-storage.ts and model-registry.ts.
 */

import { isAbsolute } from "node:path";
import {
	getTemplateEnvVarNames,
	parseConfigValueReference,
	renderConfigTemplate,
	resolveHeaderValues,
} from "@earendil-works/pi-ai/utils/config-template";
import { execSync, spawnSync } from "child_process";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "../utils/shell.ts";

// Cache for shell command results (persists for process lifetime)
const commandResultCache = new Map<string, string | undefined>();
function resolveEnvConfigValue(name: string, env?: Record<string, string>): string | undefined {
	return env?.[name] || process.env[name] || undefined;
}

export function getConfigValueEnvVarName(config: string): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type !== "template") return undefined;
	return reference.parts.length === 1 && reference.parts[0]?.type === "env" ? reference.parts[0].name : undefined;
}

export function getConfigValueEnvVarNames(config: string): string[] {
	const reference = parseConfigValueReference(config);
	return reference.type === "template" ? getTemplateEnvVarNames(reference.parts) : [];
}

export function getMissingConfigValueEnvVarNames(config: string, env?: Record<string, string>): string[] {
	return getConfigValueEnvVarNames(config).filter((name) => resolveEnvConfigValue(name, env) === undefined);
}

export function isCommandConfigValue(config: string): boolean {
	return parseConfigValueReference(config).type === "command";
}

export function isConfigValueConfigured(config: string, env?: Record<string, string>): boolean {
	return getMissingConfigValueEnvVarNames(config, env).length === 0;
}

/**
 * Resolve a config value (API key, header value, etc.) to an actual value.
 * - If starts with "!", executes the rest as a shell command and uses stdout (cached)
 * - Interpolates "$ENV_VAR" or "${ENV_VAR}" references with the named environment variable
 * - In non-command values, "$$" escapes a literal "$" and "$!" escapes a literal "!"
 * - Otherwise treats the value as a literal
 */
export function resolveConfigValue(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommand(reference.config);
	}
	return renderConfigTemplate(reference.parts, (name) => resolveEnvConfigValue(name, env));
}

function executeWithConfiguredShell(command: string): { executed: boolean; value: string | undefined } {
	try {
		const { shell, args, commandTransport } = getShellConfig();
		const transport = commandTransport ?? "argv";
		const commandFromStdin = transport === "stdin";
		const result = spawnSync(shell, transport === "argv" ? [...args, command] : args, {
			encoding: "utf-8",
			env: transport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : undefined,
			input: commandFromStdin ? command : undefined,
			timeout: 10000,
			stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "ignore"],
			shell: false,
			windowsHide: true,
		});

		if (result.error) {
			const error = result.error as NodeJS.ErrnoException;
			if (error.code === "ENOENT") {
				return { executed: false, value: undefined };
			}
			return { executed: true, value: undefined };
		}

		if (result.status !== 0) {
			return { executed: true, value: undefined };
		}

		const value = (result.stdout ?? "").trim();
		return { executed: true, value: value || undefined };
	} catch {
		return { executed: false, value: undefined };
	}
}

function executeWithDefaultShell(command: string): string | undefined {
	try {
		const output = execSync(command, {
			encoding: "utf-8",
			timeout: 10000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return output.trim() || undefined;
	} catch {
		return undefined;
	}
}

function executeCommandUncached(commandConfig: string): string | undefined {
	const command = commandConfig.slice(1);
	return process.platform === "win32"
		? (() => {
				const configuredResult = executeWithConfiguredShell(command);
				return configuredResult.executed ? configuredResult.value : executeWithDefaultShell(command);
			})()
		: executeWithDefaultShell(command);
}

function executeCommand(commandConfig: string): string | undefined {
	if (commandResultCache.has(commandConfig)) {
		return commandResultCache.get(commandConfig);
	}

	const result = executeCommandUncached(commandConfig);
	commandResultCache.set(commandConfig, result);
	return result;
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveConfigValueUncached(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommandUncached(reference.config);
	}
	return renderConfigTemplate(reference.parts, (name) => resolveEnvConfigValue(name, env));
}

export function resolveConfigValueOrThrow(
	config: string,
	description: string,
	env?: Record<string, string>,
	scope?: ScopedConfigValueOptions,
): string {
	const resolvedValue = scope
		? createScopedConfigValueResolver({
				...scope,
				env: Object.assign(Object.create(null), scope.env, env),
			}).resolveUncached(config)
		: resolveConfigValueUncached(config, env);
	if (resolvedValue !== undefined) {
		return resolvedValue;
	}

	// Never consult ambient variables or include command text in scoped diagnostics.
	if (scope) throw new Error(`Failed to resolve ${description} in scoped configuration`);
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		throw new Error(`Failed to resolve ${description} from shell command: ${reference.config.slice(1)}`);
	}

	if (reference.type === "template") {
		const missingEnvVars = getMissingConfigValueEnvVarNames(config, env);
		if (missingEnvVars.length === 1) {
			throw new Error(`Failed to resolve ${description} from environment variable: ${missingEnvVars[0]}`);
		}
		if (missingEnvVars.length > 1) {
			throw new Error(`Failed to resolve ${description} from environment variables: ${missingEnvVars.join(", ")}`);
		}
	}

	throw new Error(`Failed to resolve ${description}`);
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveHeaders(
	headers: Record<string, string> | undefined,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const resolvedValue = resolveConfigValue(value, env);
		if (resolvedValue) {
			resolved[key] = resolvedValue;
		}
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export function resolveHeadersOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
	env?: Record<string, string>,
	scope?: ScopedConfigValueOptions,
): Record<string, string> | undefined {
	return resolveHeaderValues(headers, (key, value) =>
		resolveConfigValueOrThrow(value, `${description} header "${key}"`, env, scope),
	);
}

/** Forget the cached result of one config value, so its next resolution runs the command again. */
export function clearConfigValueCacheEntry(config: string): void {
	commandResultCache.delete(config);
}

/** Clear the config value command cache. Exported for testing. */
export function clearConfigValueCache(): void {
	commandResultCache.clear();
}

/** Explicit command and environment scope for a seat in a shared runtime. */
export interface ScopedConfigValueOptions {
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly shell: {
		readonly shell: string;
		readonly args: readonly string[];
		readonly commandTransport?: "argv" | "stdin";
	};
}

/** The scope of a hosted seat. The shell is the one `execSync` uses for the same command in a standalone pi. */
export function seatConfigScope(cwd: string, env: Readonly<NodeJS.ProcessEnv>): ScopedConfigValueOptions {
	const defined = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
	return { cwd, env: Object.fromEntries(defined), shell: { shell: "/bin/sh", args: ["-c"] } };
}

/**
 * Resolve configuration within one seat's explicit environment and cwd. Command results
 * belong to the resolver, not the process; discard the resolver when its identity changes.
 * The caller must supply a trusted absolute shell path and a complete allowed environment.
 */
export function createScopedConfigValueResolver(options: ScopedConfigValueOptions) {
	const cwd = options.cwd;
	const { shell, commandTransport } = options.shell;
	const args = [...options.shell.args];
	if (!isAbsolute(cwd) || !isAbsolute(shell)) {
		throw new Error("Scoped configuration requires absolute cwd and shell paths");
	}
	const env: Record<string, string> = Object.assign(Object.create(null), options.env);
	const cache = new Map<string, string | undefined>();

	function resolveUncached(config: string): string | undefined {
		const reference = parseConfigValueReference(config);
		if (reference.type === "template") {
			return renderConfigTemplate(reference.parts, (name) => env[name] || undefined);
		}
		const command = reference.config.slice(1);
		const fromStdin = commandTransport === "stdin";
		try {
			const result = spawnSync(shell, fromStdin ? args : [...args, command], {
				cwd,
				env,
				encoding: "utf-8",
				input: fromStdin ? command : undefined,
				timeout: 10000,
				stdio: [fromStdin ? "pipe" : "ignore", "pipe", "ignore"],
				shell: false,
				windowsHide: true,
			});
			if (result.error || result.status !== 0) return undefined;
			return result.stdout.trim() || undefined;
		} catch {
			return undefined;
		}
	}

	return {
		resolve(config: string): string | undefined {
			if (!isCommandConfigValue(config)) return resolveUncached(config);
			if (cache.has(config)) return cache.get(config);
			const value = resolveUncached(config);
			cache.set(config, value);
			return value;
		},
		resolveUncached,
		clear(config?: string): void {
			if (config === undefined) cache.clear();
			else cache.delete(config);
		},
	};
}
