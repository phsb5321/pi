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
 * The session's environment comes from the pane that opened it, through `runtime.sessionEnv`: extension
 * contexts, the shell tools, MCP servers, key commands and output files all start from it. The seat's extension
 * modules see it, and the seat's directory, as their `process` (`core/extensions/seat-process.ts`). The rest of
 * this process (Node, settings) is the host's.
 *
 * Provider authority: this host has none of its own. A trusted owner preload configures one
 * `PilotSeatBindingResolver`; without it the host does not start. For the canonical seat identity that
 * the admitted open path produced, the resolver returns that seat's assignment — provider, model, api,
 * thinking — and that seat's own `SharedProviderAuthority`. The caller's `--model` never decides it: a
 * request that disagrees with the assignment is refused before anything is built, so a pane cannot take
 * another seat's provider, model, api or thinking. Every seat gets its own fresh `ModelRuntime` and binds
 * the existing shared invocation fence to the assigned model, which rechecks that seat's authority at
 * preparation and immediately before the invocation.
 *
 * Extensions: a seat loads what a standalone pi loads for the same pane. Every seat evaluates its own copy of each
 * module, so module state is never shared. What an extension puts on `globalThis` still is.
 *
 * Idle seats: a session that nobody used for `unloadAfterMs` is unloaded and loaded again on the next input
 * (`SessionLru`). The seat, its grant, its environment, its scratch root and the pane's screen and draft stay in
 * the host. The session goes only when its transcript has everything: a running or queued turn, a question for
 * the pane, a connected MCP server or an extension that has not answered `session_before_unload` keeps it.
 * A pane that comes back after a restart of the host asks for an unloaded seat (`unloaded: true`), so a host
 * with many seats starts at once instead of loading them all.
 *
 * A seat without a pane: its session goes on until it has nothing left to do, and is let go 5 minutes after the pane went.
 * A `release` request does the same at once, so that a standalone pi can open the file.
 *
 * A pane sends no flags. Its launcher exports them in `PI_SEAT_ARGS` (see `seatFlags`).
 *
 * ponytail: there is no transcript lock against a standalone Pi on the same file.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, statfsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	type ApiStreamSimpleFunction,
	type FauxResponseFactory,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import { parseArgs } from "../../cli/args.ts";
import { getAgentDir } from "../../config.ts";
import { registerExtensionProviders } from "../../core/agent-session-services.ts";
import { disableExtensionTranspileCache } from "../../core/extensions/loader.ts";
import { ModelRuntime, type SharedProviderAuthority } from "../../core/model-runtime.ts";
import { type ScopedConfigValueOptions, seatConfigScope } from "../../core/resolve-config-value.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { mountSharedInterface, type SharedClientContext, SharedSessionHost } from "../../core/shared-session-host.ts";
import { readSessionHeader, SessionLru } from "../../core/shared-session-lru.ts";
import { BUILTIN_PATH_PREFIX } from "../../core/source-info.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import {
	assertTrustedDirectory,
	openOwnedRegular,
	prepareHostDirectory,
	prepareScratchParent,
} from "../../core/trusted-directory.ts";
import { TurnJournal, TurnKeeper } from "../../core/turn-keeper.ts";
import { builtInExtensions } from "../../extensions/index.ts";
import { createMcpExtension } from "../../extensions/mcp/index.ts";
import { initTheme } from "../interactive/theme/theme.ts";
import { HostedInterface } from "./hosted-interface.ts";
import { PilotOpener, type PilotOpenRequest, type PilotSessionPlan } from "./pilot-opener.ts";
import { SharedSocketServer } from "./socket-server.ts";

/**
 * `launcher`: what a standalone pi loads for the same pane: the launcher's `--extension` paths, the extensions of the
 * agent directory and of a trusted project, and the built-ins. `builtin`: the built-ins only.
 */
export type PilotExtensionSet = "launcher" | "builtin";

/** The canonical identity of a seat, produced by the admitted open path (never by the caller). */
export interface PilotSeatIdentity {
	/** The real path inside the session directory that this seat writes. */
	readonly sessionFile: string;
	/** The client id the shared host derives from that path. */
	readonly clientId: string;
}

/** What the trusted owner assigned to one seat. */
export interface PilotSeatBinding {
	readonly provider: string;
	readonly model: string;
	/** The assigned api. When present, the catalog model's api must equal it. */
	readonly api?: string;
	readonly thinking?: ThinkingLevel;
	/** This seat's current authority. The host has none of its own. */
	readonly authorize: SharedProviderAuthority;
}

/** The trusted owner's answer for one canonical seat: its assignment and its authority, or nothing. */
export type PilotSeatBindingResolver = (
	seat: PilotSeatIdentity,
) => PilotSeatBinding | undefined | Promise<PilotSeatBinding | undefined>;

let configuredResolver: PilotSeatBindingResolver | undefined;

/**
 * The owner's preload calls this once, before the host starts. It mirrors `configureSharedHost`: the
 * owner imports this module and configures it; no socket client can configure the host, and the host
 * never loads an authority module itself.
 */
export function configurePilotHostAuthority(resolve: PilotSeatBindingResolver): void {
	if (configuredResolver) throw new Error("Shared pilot host authority already configured");
	if (typeof resolve !== "function") throw new Error("Shared pilot host authority must be a function");
	configuredResolver = resolve;
}

/** The configured owner resolver, or undefined when no preload configured one. */
export function getPilotHostAuthority(): PilotSeatBindingResolver | undefined {
	return configuredResolver;
}

export interface PilotPlanDependencies {
	readonly agentDir: string;
	/** A fresh runtime for one seat. Never shared between seats: each seat binds its own fence and resolves keys in its own scope. */
	readonly createModelRuntime: (scope: ScopedConfigValueOptions) => ModelRuntime | Promise<ModelRuntime>;
	/** The trusted owner's assignment and authority for the canonical seat. Required. */
	readonly resolveSeatBinding: PilotSeatBindingResolver;
	/** Throws while the host is draining, so a closing host refuses an invocation. */
	readonly assertSeatAvailable: () => void;
	readonly extensions: PilotExtensionSet;
	readonly extensionPaths: readonly string[];
	/** Continues the turns that an earlier host did not finish. */
	readonly turns?: TurnKeeper;
	readonly dialogMarker?: (clientId: string) => string;
	readonly draftPrefix?: string;
	readonly log?: (line: string) => void;
}

export interface PilotHostOptions {
	/** Default `$XDG_RUNTIME_DIR/pi-shared-host`. Owner-only; holds `host.sock`, its lock and the grants. */
	readonly socketDir?: string;
	/** The parent of the per-seat scratch roots. Default `<state home>/pi-shared-host/scratch` (disk, not `$XDG_RUNTIME_DIR`); a custom path must already exist and be trusted. */
	readonly scratchDir?: string;
	/** The only directory tree whose session files this host serves. */
	readonly sessionsDir: string;
	readonly agentDir?: string;
	/** Default `launcher`. */
	readonly extensions?: PilotExtensionSet;
	/** Extensions for every seat of this host, on top of what each seat's launcher asks for. */
	readonly extensionPaths?: readonly string[];
	/** Registers the `faux` provider with the models `echo` and `tool`. Test suites only. */
	readonly faux?: boolean;
	/** The trusted owner's seat resolver. Required: the pilot host has no authority of its own. */
	readonly resolveSeatBinding: PilotSeatBindingResolver;
	/** Replaces the seat runtime factory. Tests use it to count provider calls. */
	readonly createModelRuntime?: (scope: ScopedConfigValueOptions) => ModelRuntime | Promise<ModelRuntime>;
	/** Replaces the real session plan. Tests use it to seat synthetic sessions. */
	readonly plan?: (
		request: PilotOpenRequest,
		deps: PilotPlanDependencies,
	) => PilotSessionPlan | Promise<PilotSessionPlan>;
	/** Unload a session that was not used for this long; the next input loads it again. Default 10 minutes. 0 keeps every session loaded. */
	readonly unloadAfterMs?: number;
	/** Most sessions loaded at once: past it, the least recently used one that can go is unloaded early. Default 64. */
	readonly maxLoaded?: number;
	/**
	 * How long `close` lets users answer dialogs and turns finish their current step. Default 60 s. The service manager must wait
	 * longer than this before it kills the host.
	 */
	readonly drainMs?: number;
	/** How long a seat stays after its pane is gone, once it has nothing left to do. Default 5 minutes. */
	readonly paneGoneMs?: number;
	readonly log?: (line: string) => void;
}

const DEFAULT_UNLOAD_AFTER_MS = 10 * 60_000;
const DEFAULT_MAX_LOADED = 64;
/** Loading takes seconds of the host's only thread, and the process keeps the memory of the peak: 670 MiB after four at once. */
const MAX_LOADING = 2;
/** How often idle sessions are looked for, at most. */
const UNLOAD_SWEEP_MS = 30_000;
/** Long enough for a relay that reconnects or a pane that is restored; without an end, every closed pane would cost memory. */
const DEFAULT_PANE_GONE_MS = 5 * 60_000;

export interface PilotHost {
	readonly socketPath: string;
	readonly grantDir: string;
	readonly sessionsDir: string;
	readonly host: SharedSessionHost;
	readonly opener: PilotOpener;
	readonly server: SharedSocketServer;
	/** Which sessions are loaded. Undefined when unloading is off. */
	readonly sessions: SessionLru | undefined;
	status(): unknown;
	close(): Promise<void>;
}

const FAUX_PROVIDER = "faux";
const DEFAULT_DRAIN_MS = 60_000;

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

/**
 * The launcher's flags for one seat. A pane runs only the relay, which sends no flags, so its launcher exports
 * them as a JSON array in `PI_SEAT_ARGS`. Only the flags returned here count: the model comes from the owner's
 * assignment. A second list of extensions, on the host's command line, had lost more than 30 files of a normal seat.
 */
function seatFlags(env: Readonly<Record<string, string>>) {
	if (!env.PI_SEAT_ARGS) return {};
	const args: unknown = JSON.parse(env.PI_SEAT_ARGS);
	if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string"))
		throw new Error("PI_SEAT_ARGS must be a JSON array of strings");
	const { skills, noSkills, appendSystemPrompt, excludeTools, extensions, noExtensions } = parseArgs(args);
	return { skills, noSkills, appendSystemPrompt, excludeTools, extensions, noExtensions };
}

/** Opens the file like the standalone `--session <file>`: the header keeps its id and cwd. */
export function planPilotSession(request: PilotOpenRequest, deps: PilotPlanDependencies): PilotSessionPlan {
	const exists = existsSync(request.sessionFile);
	// An unloaded seat needs only the header now; without a file there is nothing to come back to.
	const unloaded = request.unloaded === true && exists;
	let sessionManager: SessionManager | undefined = unloaded
		? undefined
		: SessionManager.open(request.sessionFile, undefined, exists ? undefined : request.cwd);
	const { cwd, id } = sessionManager
		? { cwd: sessionManager.getCwd(), id: sessionManager.getSessionId() }
		: readSessionHeader(request.sessionFile);
	// The resident plan needs the selector, not the original request and its second environment.
	const requestedModel = request.model;
	const identity = { sessionFile: request.sessionFile, clientId: request.clientId ?? "" };
	async function resolveBinding(selector?: string): Promise<PilotSeatBinding> {
		const binding = await deps.resolveSeatBinding(identity);
		if (!binding) throw new Error("Shared pilot host has no owner binding for this seat");
		if (typeof binding.authorize !== "function")
			throw new Error("Shared pilot host seat binding carries no authority");
		// A caller that names anything else is refused here, before a runtime, an SDK or a provider.
		const asked = parseModel(selector);
		if (
			asked &&
			(asked.provider !== binding.provider ||
				asked.id !== binding.model ||
				(asked.thinking ?? undefined) !== (binding.thinking ?? undefined))
		)
			throw new Error(
				`Seat assignment mismatch: this seat is assigned ${binding.provider}/${binding.model}${binding.thinking ? `:${binding.thinking}` : ""}`,
			);
		return binding;
	}
	// Isolate the authority closure from the create frame and its host callbacks.
	function recheck(binding: PilotSeatBinding, preparation: Parameters<SharedProviderAuthority>[0]) {
		const { thinking, api } = binding;
		return (current: PilotSeatBinding = binding) => {
			if (
				current.provider !== preparation.provider ||
				current.model !== preparation.model ||
				current.api !== api ||
				current.thinking !== thinking
			)
				throw new Error("Seat assignment changed since open");
			deps.assertSeatAvailable();
			if (
				binding.authorize(preparation) !== true ||
				(current !== binding && current.authorize(preparation) !== true)
			)
				throw new Error("Shared provider invocation refused by current owner");
		};
	}
	let checkOwner: ((current: PilotSeatBinding) => void) | undefined;
	let ui: HostedInterface | undefined;
	/** The seat's one interface. A seat that comes back unloaded gets it before it has a session. */
	function mount(context: SharedClientContext): HostedInterface {
		ui ??= new HostedInterface({
			dialogMarker: deps.dialogMarker?.(context.clientId),
			draftFile: () => {
				if (!deps.draftPrefix) return undefined;
				// A brand new editor has no persisted session ID until its first message.
				const { HERDR_SESSION, HERDR_PANE_ID } = context.env;
				const key = [
					identity.sessionFile,
					cwd,
					existsSync(identity.sessionFile) ? id : null,
					HERDR_SESSION,
					HERDR_PANE_ID,
				];
				return deps.draftPrefix + createHash("sha256").update(JSON.stringify(key)).digest("hex");
			},
			spawnHook: context.spawnHook,
			run: context.run,
			env: context.env,
			log: deps.log,
		});
		context.mountInterface?.(ui);
		return ui;
	}
	// The pane may change the assigned level (/thinking); an unload must not change it back.
	let thinkingLevel: ThinkingLevel | undefined;
	return {
		cwd,
		mount,
		async assertReattach(selector) {
			if (!checkOwner && !unloaded) throw new Error("Seat has no resident assignment");
			const binding = await resolveBinding(selector);
			// Before the first load there is no resident assignment to compare with; that load checks the authority.
			checkOwner?.(binding);
		},
		async create(context) {
			// Transfer the single manager to the hosted session. A retained plan must not
			// own its history after disposal: a session the host unloaded is opened again from its file.
			const again = checkOwner !== undefined;
			if (!sessionManager && !again && !unloaded) throw new Error("Pilot plan already consumed");
			const manager = sessionManager ?? SessionManager.open(identity.sessionFile);
			sessionManager = undefined;
			const flags = seatFlags(context.env);
			// Nobody can answer a trust question here. Without a decision the user's default counts, and "ask" means no.
			const untrusted = SettingsManager.create(cwd, deps.agentDir, { projectTrusted: false });
			const projectTrusted =
				new ProjectTrustStore(deps.agentDir).get(cwd) ??
				(!hasTrustRequiringProjectResources(cwd) || untrusted.getDefaultProjectTrust() === "always");
			const settingsManager = projectTrusted
				? SettingsManager.create(cwd, deps.agentDir, { projectTrusted })
				: untrusted;
			const binding = await resolveBinding(requestedModel);
			// An unload changes nothing about the seat: another assignment needs a new open, as for a resident one.
			checkOwner?.(binding);
			// One fresh runtime per seat: a shared runtime would let one seat's binding stand for another.
			// Key commands such as a privacy gate or an account choice look at the seat's directory and environment.
			const modelRuntime = await deps.createModelRuntime(seatConfigScope(cwd, context.env));
			modelRuntime.preserveHostRegistrations();
			context.keepHostProviders?.();
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir: deps.agentDir,
				settingsManager,
				// Bind the built-in MCP extension to this host's agent directory, not the host process's own.
				extensionFactories: builtInExtensions.map((entry) =>
					entry.name === "mcp"
						? {
								name: "mcp",
								factory: createMcpExtension({ retainIdleConnections: true, agentDir: deps.agentDir }),
								replaceable: true,
								builtin: true,
							}
						: entry,
				),
				extensionSeat: { cwd, env: context.env },
				...(deps.extensions === "builtin"
					? {
							// Without discovery nothing finds the built-ins, so name them.
							noExtensions: true,
							additionalExtensionPaths: builtInExtensions.map(({ name }) => `${BUILTIN_PATH_PREFIX}${name}`),
						}
					: {
							noExtensions: flags.noExtensions,
							additionalExtensionPaths: [...deps.extensionPaths, ...(flags.extensions ?? [])],
						}),
				additionalSkillPaths: flags.skills,
				noSkills: flags.noSkills,
				appendSystemPrompt: flags.appendSystemPrompt,
			});
			await loader.reload();
			// The assigned model (or its API) may be supplied by an extension. Check the effective catalog.
			const diagnostics = await registerExtensionProviders(loader, modelRuntime);
			const model = modelRuntime.getModel(binding.provider, binding.model);
			if (!model) throw new Error(`Model ${binding.provider}/${binding.model} is not available in the shared host`);
			if (binding.api !== undefined && model.api !== binding.api)
				throw new Error(`Seat assignment api mismatch: ${binding.provider}/${binding.model} is not ${binding.api}`);
			if (binding.thinking !== undefined && !getSupportedThinkingLevels(model).includes(binding.thinking))
				throw new Error(
					`Seat assignment thinking mismatch: ${binding.provider}/${binding.model} does not support ${binding.thinking}`,
				);
			const authorize: SharedProviderAuthority = (invocation) => {
				deps.assertSeatAvailable();
				return binding.authorize(invocation);
			};
			// The existing fence: exact identity, and this seat's authority is rechecked at preparation and
			// immediately before the invocation.
			modelRuntime.bindSharedInvocationFence({ provider: model.provider, id: model.id, api: model.api }, authorize);
			const preparation = Object.freeze({
				provider: model.provider,
				model: model.id,
				api: model.api,
				baseUrl: model.baseUrl,
				operation: "stream" as const,
				stage: "prepare" as const,
			});
			if (authorize(preparation) !== true) throw new Error("Shared provider invocation refused by current owner");
			// A replacement assignment, even with the same selector, cannot take over the resident runtime.
			const revalidate = recheck(binding, preparation);
			const { session } = await createAgentSession({
				cwd,
				agentDir: deps.agentDir,
				resourceLoader: loader,
				settingsManager,
				sessionManager: manager,
				modelRuntime,
				model,
				// The assigned thinking, never the caller's.
				thinkingLevel: thinkingLevel ?? binding.thinking,
				excludeTools: flags.excludeTools,
				sessionStartEvent: { type: "session_start", reason: again ? "reload" : exists ? "resume" : "startup" },
			});
			const recover = deps.turns?.keep(context.clientId, session);
			// The interface starts the extensions, exactly as a normal Pi does: with a user interface and in "tui" mode.
			// One interface per seat: a session that is loaded again gets the same one.
			const seatUi = mount(context);
			await mountSharedInterface(context, session, revalidate, seatUi, () =>
				seatUi.adopt(session, {
					cwd,
					agentDir: deps.agentDir,
					modelRuntime,
					settingsManager,
					resourceLoader: loader,
					diagnostics,
				}),
			);
			session.subscribe((event) => {
				if (event.type === "thinking_level_changed") thinkingLevel = event.level;
			});
			checkOwner = revalidate;
			// Not awaited: a continued turn can run for hours, and the pane shows it from its start.
			if (recover)
				setImmediate(() => {
					const recovered = context.run ? context.run(recover) : recover();
					recovered.catch((error: unknown) => deps.log?.(`${context.clientId}: ${String(error)}`));
				});
			return session;
		},
	};
}

/** Checks the shape of a pane's open request; anything else is a refusal before a file is named. */
export function parseOpenRequest(request: unknown): PilotOpenRequest {
	if (!request || typeof request !== "object") throw new Error("open request must be an object");
	const { sessionFile, cwd, env, model, unloaded } = request as Record<string, unknown>;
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
	if (unloaded !== undefined && typeof unloaded !== "boolean")
		throw new Error("open request unloaded must be a boolean");
	return { sessionFile, cwd, env: Object.freeze(snapshot), model, unloaded };
}

/** Runs tasks in the order they came, at most `limit` at a time. */
function limitConcurrency(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
	let free = limit;
	const waiting: Array<() => void> = [];
	return async (task) => {
		if (free > 0) free--;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		try {
			return await task();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else free++;
		}
	};
}

export async function startPilotHost(options: PilotHostOptions): Promise<PilotHost> {
	const log = options.log ?? (() => {});
	// Every seat's screen listens for the process exit, so the default warning at 11 listeners means nothing here.
	process.setMaxListeners(0);
	// The host renders every pane's screen; the theme is host-wide, like InteractiveMode's.
	initTheme("dark");
	// Fail closed BEFORE anything is created, chmod'ed or removed: a custom socketDir must already exist and be trusted.
	const socketDir = prepareHostDirectory(options.socketDir, process.env.XDG_RUNTIME_DIR, "pi-shared-host");
	const scratchParent = prepareScratchParent(options.scratchDir);
	const socketPath = join(socketDir, "host.sock");
	const grantDir = join(socketDir, "grants");
	const agentDir = resolve(options.agentDir ?? getAgentDir());
	if (typeof options.resolveSeatBinding !== "function")
		throw new Error("Shared pilot host requires an owner seat binding resolver; it mints none of its own");
	let draining = false;
	let closing = false;
	const assertSeatAvailable = () => {
		if (closing) throw new Error("Shared pilot host is closing");
	};
	const createModelRuntime =
		options.createModelRuntime ??
		(async (configScope: ScopedConfigValueOptions) => {
			const runtime = await ModelRuntime.create({
				configScope,
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
			});
			if (options.faux) registerFauxEchoModels(runtime);
			return runtime;
		});
	// Beside the scratch roots: on disk, so a running turn is still known after a reboot.
	const turnDir = join(dirname(scratchParent), "turns");
	const turns = new TurnKeeper(new TurnJournal(turnDir), (clientId, error) =>
		log(`${clientId}: turn record: ${error instanceof Error ? error.message : String(error)}`),
	);
	// The opener derives the id from the canonical session path, never from the pane's request fields.
	const dialogMarker = (clientId: string) => join(turnDir, `${clientId}.dialog`);
	// The service manager removes its socket directory on stop. Use only private, volatile host storage
	// outside that directory. Never use the pane's environment, state home or transcript for unsent text.
	const runtime = process.env.XDG_RUNTIME_DIR || socketDir;
	let draftPrefix: string | undefined;
	try {
		assertTrustedDirectory(runtime, "draft directory");
		if (statfsSync(runtime).type === 0x01021994) {
			draftPrefix = join(runtime, `.pi-draft-${createHash("sha256").update(socketPath).digest("hex")}-`);
		}
	} catch {
		log("No trusted runtime directory for editor drafts");
	}
	const deps: PilotPlanDependencies = {
		agentDir,
		draftPrefix,
		dialogMarker,
		turns,
		createModelRuntime,
		resolveSeatBinding: options.resolveSeatBinding,
		assertSeatAvailable,
		extensions: options.extensions ?? "launcher",
		extensionPaths: [...(options.extensionPaths ?? [])],
		log,
	};
	const plan = options.plan ?? planPilotSession;
	// The jiti disk cache is off in a shared host: its directory follows a TMPDIR that seats can re-point and holds unauthenticated code.
	disableExtensionTranspileCache();
	// Every seat gets a private scratch root under the host's own 0700 directory; the host's process.env is never written.
	const host = new SharedSessionHost({
		isolateApiProviders: true,
		seatScratchParent: scratchParent,
		onScratchLeft: (clientId, root, note) =>
			log(`scratch root of ${clientId} left in place for the reaper (${root})${note ? `: ${note}` : ""}`),
	});
	const unloadAfterMs = options.unloadAfterMs ?? DEFAULT_UNLOAD_AFTER_MS;
	const sessions =
		unloadAfterMs > 0
			? new SessionLru({
					maxLive: options.maxLoaded ?? DEFAULT_MAX_LOADED,
					maxLoading: MAX_LOADING,
					objection: (session) => session.extensionRunner.findUnloadObjection(),
				})
			: undefined;
	// `SessionLru` has its own limit. Without it, every pane of a restarted host asks for its session at the same moment.
	const oneOfFew = limitConcurrency(MAX_LOADING);
	const opener = new PilotOpener(
		{
			sessionsDir: options.sessionsDir,
			plan: async (request) => {
				const seat = await plan(request, deps);
				if (!sessions) return { ...seat, create: (context) => oneOfFew(() => seat.create(context)) };
				const load = async (_file: string, context: SharedClientContext) => ({
					session: await seat.create(context),
				});
				// A seat with a cut turn is loaded now: nobody may ever type into it again.
				const cold =
					request.unloaded === true &&
					existsSync(request.sessionFile) &&
					!(request.clientId !== undefined && turns.owes(request.clientId));
				// Nothing is built for an unloaded seat, so the owner is asked here whether it exists at all.
				if (cold) await seat.assertReattach(request.model);
				return {
					cwd: seat.cwd,
					assertReattach: (model) => seat.assertReattach(model),
					create: (context) => {
						seat.mount?.(context);
						const open = cold
							? sessions.open(request.sessionFile, load)
							: sessions.openLoaded(request.sessionFile, load);
						return open(context);
					},
				};
			},
			onRefusal: (file, reason) => log(`refused ${file}: ${reason}`),
		},
		host,
	);
	const status = () => ({
		pid: process.pid,
		draining,
		extensions: deps.extensions,
		extensionPaths: deps.extensionPaths.length,
		seats: opener.list().map((seat) => {
			const record = sessions?.record(seat.sessionId);
			// `heldBy`: why an idle session could not be unloaded the last time.
			return {
				...seat,
				pendingDialog: host.hasPendingDialog(seat.clientId),
				loaded: record?.live ?? true,
				...(record?.heldBy ? { heldBy: record.heldBy } : {}),
			};
		}),
	});
	let sweeping = false;
	const sweep =
		sessions &&
		setInterval(
			async () => {
				if (sweeping) return;
				sweeping = true;
				try {
					await sessions.evictIdle(unloadAfterMs);
				} catch (error) {
					log(`unload failed: ${error instanceof Error ? error.message : String(error)}`);
				} finally {
					sweeping = false;
				}
			},
			Math.min(unloadAfterMs, UNLOAD_SWEEP_MS),
		).unref();
	const paneGoneMs = options.paneGoneMs ?? DEFAULT_PANE_GONE_MS;
	/** Since when each seat has no pane. */
	const gone = new Map<string, number>();
	const letGo = setInterval(
		async () => {
			for (const { sessionFile, clientId, attached } of opener.list()) {
				const since = gone.get(sessionFile) ?? Date.now();
				if (attached) gone.delete(sessionFile);
				else gone.set(sessionFile, since);
				if (attached || Date.now() - since < paneGoneMs) continue;
				try {
					// A seat that still works is asked again on the next round.
					if ((await opener.letGo(sessionFile)) !== undefined) continue;
					gone.delete(sessionFile);
					log(`let go of ${clientId}: its pane is gone`);
				} catch (error) {
					log(`${clientId}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		},
		Math.min(paneGoneMs, UNLOAD_SWEEP_MS),
	).unref();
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
			const parsed = parseOpenRequest(request);
			if (draining) {
				// Keep only the route back to a live question. The opener still checks ownership and the writer claim.
				const { file } = opener.resolve(parsed.sessionFile);
				const seat = opener.list().find((entry) => entry.sessionFile === file);
				if (!seat || !host.hasPendingDialog(seat.clientId)) throw new Error("Shared host is draining");
			}
			const credentials = await opener.open(parsed);
			const issued = server?.issueGrant(credentials);
			if (!issued) throw new Error("Shared host is closing");
			return { grantFile: issued };
		},
		release: async (request) => {
			const { sessionFile } = (request ?? {}) as Record<string, unknown>;
			if (typeof sessionFile !== "string") throw new Error("release request needs sessionFile");
			const held = await opener.letGo(sessionFile);
			if (held !== undefined) throw new Error(held);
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
		sessions,
		status,
		close: async () => {
			clearInterval(sweep);
			clearInterval(letGo);
			draining = true;
			// A command can be waiting for input on an idle session. Snapshot just the IDs before disposal can
			// cancel a tool's question. Both waits share the same deadline, shorter than the service stop timeout.
			let unanswered: string[] = [];
			await turns.drain(options.drainMs ?? DEFAULT_DRAIN_MS, () => {
				unanswered = opener
					.list()
					.map((seat) => seat.clientId)
					.filter((id) => host.hasPendingDialog(id));
				return unanswered.length > 0;
			});
			opener.close();
			closing = true;
			// Before releasing the socket lock. A new host cannot resume a promise or safely replay a command.
			const failed: string[] = [];
			for (const { clientId } of opener.list()) {
				try {
					if (unanswered.includes(clientId) || host.hasPendingDialog(clientId)) {
						closeSync(openOwnedRegular(dialogMarker(clientId), "append", "interrupted dialog"));
					} else {
						host.saveDraft(clientId);
					}
				} catch (error) {
					failed.push(`${clientId}: ${error}`);
				}
			}
			await server?.close();
			await host.close();
			if (failed.length) throw new Error(`Could not preserve editor state: ${failed.join("; ")}`);
		},
	};
}
