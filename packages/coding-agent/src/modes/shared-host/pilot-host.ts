/**
 * The pilot host: one process that owns the Pi sessions of one seat directory.
 *
 * Problem: the shared session host (`core/shared-session-host.ts`) is an in-process API. A pane
 * cannot use it until something decides which session file a pane may open, turns the file into a
 * real AgentSession, and hands the pane a grant.
 *
 * Solution: `startPilotHost` composes the three pieces that exist. `PilotOpener` admits files inside
 * one session directory and maps each to one client identity. The plan opens the file exactly as the
 * standalone `--session <file>` does (same SessionManager, same header id and cwd) and builds the
 * session with `createAgentSession`, so extensions, settings and tools load the usual way. The
 * socket server seats panes and renders their screens.
 *
 * The session's environment comes from the pane that opened it: extension contexts through
 * `runtime.sessionEnv` and the bash tool through the shared spawn hook. The rest of this process
 * (Node, settings, the extension modules per cwd) is the host's.
 *
 * Provider authority: this host has none of its own. Whoever starts it must supply a current-owner
 * `SharedProviderAuthority`; without one the host does not start. Every seat gets its own fresh
 * `ModelRuntime` and binds the existing shared invocation fence to the model the pane was assigned, so
 * a seat cannot reach a provider, a model or an api it was not given, and two seats cannot overwrite
 * one binding. The fence rechecks the owner at preparation and immediately before the invocation.
 *
 * Extensions: the host loads the launcher's `--extension` paths and the built-ins, never the user's
 * extensions directory. Whether that set is safe for several sessions in one process is an open
 * question (evidence/MOBILIZE-20261204/EXT-GLOBALS/AUDIT.md); the pilot says so instead of guessing.
 *
 * ponytail: one bash tool per seat carries the spawn hook. MCP, skills and packages load as in a
 * standalone Pi. There is no transcript lock against a standalone Pi on the same file.
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type ApiStreamSimpleFunction,
	type FauxResponseFactory,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import { getAgentDir } from "../../config.ts";
import type { ToolDefinition } from "../../core/extensions/index.ts";
import { ModelRuntime, type SharedProviderAuthority } from "../../core/model-runtime.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { SharedSessionHost } from "../../core/shared-session-host.ts";
import { createBashToolDefinition } from "../../core/tools/bash.ts";
import { builtInExtensions } from "../../extensions/index.ts";
import { initTheme } from "../interactive/theme/theme.ts";
import { PilotOpener, type PilotOpenRequest, type PilotSessionPlan } from "./pilot-opener.ts";
import { SharedSocketServer } from "./socket-server.ts";

/** `launcher`: the launcher's `--extension` paths and the built-ins. `builtin`: the built-ins only. */
export type PilotExtensionSet = "launcher" | "builtin";

export interface PilotPlanDependencies {
	readonly agentDir: string;
	/** A fresh runtime for one seat. Never shared between seats: each seat binds its own fence. */
	readonly createModelRuntime: () => ModelRuntime | Promise<ModelRuntime>;
	/** The current owner's provider admission. Required; the pilot mints none. */
	readonly authorizeProviderInvocation: SharedProviderAuthority;
	/** Throws while the host is draining, so a closing host refuses an invocation. */
	readonly assertSeatAvailable: () => void;
	readonly extensions: PilotExtensionSet;
	readonly extensionPaths: readonly string[];
}

export interface PilotHostOptions {
	/** Default `$XDG_RUNTIME_DIR/pi-shared-host`. Owner-only; holds `host.sock`, its lock and the grants. */
	readonly socketDir?: string;
	/** The only directory tree whose session files this host serves. */
	readonly sessionsDir: string;
	readonly agentDir?: string;
	/** Default `launcher`. */
	readonly extensions?: PilotExtensionSet;
	/** The launcher's `--extension` paths. */
	readonly extensionPaths?: readonly string[];
	/** Registers the `faux` provider with the models `echo` and `tool`. Test suites only. */
	readonly faux?: boolean;
	/** The current owner's provider admission. Required: the pilot host has no authority of its own. */
	readonly authorizeProviderInvocation: SharedProviderAuthority;
	/** Replaces the seat runtime factory. Tests use it to count provider calls. */
	readonly createModelRuntime?: () => ModelRuntime | Promise<ModelRuntime>;
	/** Replaces the real session plan. Tests use it to seat synthetic sessions. */
	readonly plan?: (
		request: PilotOpenRequest,
		deps: PilotPlanDependencies,
	) => PilotSessionPlan | Promise<PilotSessionPlan>;
	readonly log?: (line: string) => void;
}

export interface PilotHost {
	readonly socketPath: string;
	readonly grantDir: string;
	readonly sessionsDir: string;
	readonly host: SharedSessionHost;
	readonly opener: PilotOpener;
	readonly server: SharedSocketServer;
	status(): unknown;
	close(): Promise<void>;
}

const FAUX_PROVIDER = "faux";

function textOf(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => typeof part === "object" && part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/**
 * `echo` answers "echo: <prompt>". `tool` first runs `pwd` through the session's bash tool, then
 * answers, so a turn also exercises the spawn hook and the tool hooks.
 */
/** Test suites only: registers the faux provider with the models `echo` and `tool` on one runtime. */
export function registerFauxEchoModels(modelRuntime: ModelRuntime): void {
	const faux = registerFauxProvider({ models: [{ id: "echo" }, { id: "tool" }] });
	const inner = getApiProvider(faux.api);
	if (!inner) throw new Error("The faux api is not registered");
	const step: FauxResponseFactory = (context, _options, _state, model) => {
		const messages = context.messages;
		if (model.id === "tool" && messages.at(-1)?.role !== "toolResult")
			return fauxAssistantMessage(fauxToolCall("bash", { command: "pwd" }), { stopReason: "toolUse" });
		return fauxAssistantMessage(`echo: ${textOf(messages.findLast((message) => message.role === "user"))}`);
	};
	const streamSimple: ApiStreamSimpleFunction = (model, context, options) => {
		faux.appendResponses([step]);
		return inner.streamSimple(model, context, options);
	};
	// The wrapper takes the faux core's own api id, so the core's api check passes; it keeps the queue filled.
	registerApiProvider({ api: faux.api, stream: inner.stream, streamSimple }, "shared-pilot-host");
	modelRuntime.registerProvider(FAUX_PROVIDER, {
		baseUrl: faux.models[0].baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((model) => ({
			id: model.id,
			name: model.name,
			api: faux.api,
			reasoning: model.reasoning,
			input: model.input,
			cost: model.cost,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		})),
	});
}

function parseModel(model: string | undefined): { provider: string; id: string; thinking?: ThinkingLevel } | undefined {
	if (model === undefined || model === "") return undefined;
	const match = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?::([a-z]+))?$/.exec(model);
	if (!match) throw new Error(`Model "${model}" is not provider/model[:thinking]`);
	return { provider: match[1], id: match[2], thinking: match[3] as ThinkingLevel | undefined };
}

/** Opens the file like the standalone `--session <file>`: the header keeps its id and cwd. */
export function planPilotSession(request: PilotOpenRequest, deps: PilotPlanDependencies): PilotSessionPlan {
	const exists = existsSync(request.sessionFile);
	const sessionManager = SessionManager.open(request.sessionFile, undefined, exists ? undefined : request.cwd);
	const cwd = sessionManager.getCwd();
	return {
		cwd,
		async create(context) {
			const settingsManager = SettingsManager.create(cwd, deps.agentDir);
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir: deps.agentDir,
				settingsManager,
				extensionFactories: builtInExtensions,
				noExtensions: true,
				additionalExtensionPaths: deps.extensions === "builtin" ? [] : [...deps.extensionPaths],
			});
			await loader.reload();
			loader.getExtensions().runtime.sessionEnv = context.env;
			// A hosted seat is always assigned a model: the fence pins provider, model and api, so a
			// seat that names none cannot be pinned and is refused before anything is built.
			const selection = parseModel(request.model);
			if (!selection) throw new Error("A hosted seat needs an assigned model (provider/model[:thinking])");
			// One fresh runtime per seat: a shared runtime would let one seat's binding stand for another.
			const modelRuntime = await deps.createModelRuntime();
			const model = modelRuntime.getModel(selection.provider, selection.id);
			if (!model) throw new Error(`Model ${selection.provider}/${selection.id} is not available in the shared host`);
			const authorize: SharedProviderAuthority = (invocation) => {
				deps.assertSeatAvailable();
				return deps.authorizeProviderInvocation(invocation);
			};
			// The existing fence: exact identity, and the owner is rechecked at preparation and at invoke.
			modelRuntime.bindSharedInvocationFence({ provider: model.provider, id: model.id, api: model.api }, authorize);
			// Fail closed before the SDK boundary: one current-owner check at preparation. A stale or
			// substituted authorization must not reach createAgentSession, let alone a provider.
			if (
				authorize(
					Object.freeze({
						provider: model.provider,
						model: model.id,
						api: model.api,
						baseUrl: model.baseUrl,
						operation: "stream" as const,
						stage: "prepare" as const,
					}),
				) !== true
			)
				throw new Error("Shared provider invocation refused by current owner");
			const { session } = await createAgentSession({
				cwd,
				agentDir: deps.agentDir,
				resourceLoader: loader,
				settingsManager,
				sessionManager,
				modelRuntime,
				model,
				thinkingLevel: selection.thinking,
				sessionStartEvent: { type: "session_start", reason: exists ? "resume" : "startup" },
				// The same bash tool, with the seat's environment for everything it spawns.
				customTools: [createBashToolDefinition(cwd, { spawnHook: context.spawnHook }) as ToolDefinition],
			});
			return session;
		},
	};
}

/** Checks the shape of a pane's open request; anything else is a refusal before a file is named. */
export function parseOpenRequest(request: unknown): PilotOpenRequest {
	if (!request || typeof request !== "object") throw new Error("open request must be an object");
	const { sessionFile, cwd, env, model } = request as Record<string, unknown>;
	if (
		typeof sessionFile !== "string" ||
		typeof cwd !== "string" ||
		!env ||
		typeof env !== "object" ||
		Array.isArray(env)
	)
		throw new Error("open request needs sessionFile, cwd and env");
	const snapshot: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) snapshot[key] = String(value);
	}
	if (model !== undefined && typeof model !== "string") throw new Error("open request model must be a string");
	return { sessionFile, cwd, env: Object.freeze(snapshot), model };
}

export async function startPilotHost(options: PilotHostOptions): Promise<PilotHost> {
	const log = options.log ?? (() => {});
	// The host renders every pane's screen; the theme is host-wide, like InteractiveMode's.
	initTheme("dark");
	const runtimeDir = process.env.XDG_RUNTIME_DIR;
	const socketDir = options.socketDir ?? (runtimeDir ? join(runtimeDir, "pi-shared-host") : undefined);
	if (!socketDir) throw new Error("The shared pilot host needs socketDir or XDG_RUNTIME_DIR");
	mkdirSync(socketDir, { recursive: true, mode: 0o700 });
	chmodSync(socketDir, 0o700);
	const socketPath = join(socketDir, "host.sock");
	const grantDir = join(socketDir, "grants");
	const agentDir = resolve(options.agentDir ?? getAgentDir());
	if (typeof options.authorizeProviderInvocation !== "function")
		throw new Error("Shared pilot host requires provider invocation authority; it mints none of its own");
	let closing = false;
	const assertSeatAvailable = () => {
		if (closing) throw new Error("Shared pilot host is closing");
	};
	const createModelRuntime =
		options.createModelRuntime ??
		(async () => {
			const runtime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
			});
			if (options.faux) registerFauxEchoModels(runtime);
			return runtime;
		});
	const deps: PilotPlanDependencies = {
		agentDir,
		createModelRuntime,
		authorizeProviderInvocation: options.authorizeProviderInvocation,
		assertSeatAvailable,
		extensions: options.extensions ?? "launcher",
		extensionPaths: [...(options.extensionPaths ?? [])],
	};
	const plan = options.plan ?? planPilotSession;
	const host = new SharedSessionHost();
	const opener = new PilotOpener(
		{
			sessionsDir: options.sessionsDir,
			plan: (request) => plan(request, deps),
			onRefusal: (file, reason) => log(`refused ${file}: ${reason}`),
		},
		host,
	);
	const status = () => ({
		pid: process.pid,
		extensions: deps.extensions,
		extensionPaths: deps.extensionPaths.length,
		seats: opener.list(),
	});
	let server: SharedSocketServer | undefined;
	server = await SharedSocketServer.listen({
		host,
		socketPath,
		grantDir,
		status,
		// A grant stops claiming its seat once the pane attached, was refused, or let it expire.
		onAttach: (clientId) => opener.release(clientId),
		onGrantExpired: (clientId) => opener.release(clientId),
		open: async (request) => {
			const credentials = await opener.open(parseOpenRequest(request));
			const issued = server?.issueGrant(credentials);
			if (!issued) throw new Error("Shared host is closing");
			return { grantFile: issued };
		},
	});
	log(
		`listening ${socketPath} (sessions ${opener.sessionsDir}, extensions ${deps.extensions}:${deps.extensionPaths.length})`,
	);
	return {
		socketPath,
		grantDir,
		sessionsDir: opener.sessionsDir,
		host,
		opener,
		server,
		status,
		close: async () => {
			closing = true;
			opener.close();
			await server?.close();
			await host.close();
		},
	};
}
