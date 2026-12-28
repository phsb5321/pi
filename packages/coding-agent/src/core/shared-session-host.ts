/**
 * One host process, many clients: each client owns one AgentSession that the host keeps alive
 * across detach and reattach.
 *
 * Problem: a pane that runs its own Pi pays a whole runtime. Hosting the sessions in one process
 * removes that cost, but three things then break by default:
 * - identity: any caller that knows a session id could attach to it;
 * - environment: tools spawn with the host's live `process.env`, so every client sees one env;
 * - reconnect: a client that detaches mid-turn misses the entries written while it was gone.
 *
 * This module fixes those three for in-process clients. A client registers once with a secret,
 * its cwd and an env snapshot; `attach` checks the secret, at most one attachment per client
 * exists, and `attach({ after })` returns every entry written after the client's cursor. Events
 * that arrive before the first `subscribe` are buffered, so replay and live delivery have no gap.
 * Replay entries, messages and events are copies: a presentation cannot edit the host's transcript.
 *
 * ponytail: in-process API only. The env snapshot covers spawned tools, not Node extensions or
 * settings (extensions stay off); the one-writer check is per host process, not a file lock.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createApiProviderScope } from "@earendil-works/pi-ai/compat";
import type { Editor, Terminal } from "@earendil-works/pi-tui";
import type { AgentSession, AgentSessionEvent } from "./agent-session.ts";
import {
	createRecordedSeatScratch,
	ensurePrivateDirectory,
	recordSeatScratch,
	SEAT_SCRATCH_ENV_KEYS,
} from "./seat-scratch.ts";
import type { SessionEntry } from "./session-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "./slash-commands.ts";
import type { BashSpawnHook } from "./tools/bash.ts";

/** Session metadata the bash tool derives from the session itself; kept over the snapshot. */
const SESSION_ENV_KEYS = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

export interface SharedClientCredentials {
	readonly clientId: string;
	readonly secret: string;
}

export interface SharedClientContext {
	readonly clientId: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	/** Spawns tools with this client's env snapshot instead of the host's `process.env`. */
	readonly spawnHook: BashSpawnHook;
	/** Trusted pilot factory only; capture its transports before loading extensions. */
	readonly keepHostProviders?: () => void;
	/** Gives this client its own interface. It is kept by the client, whatever session stands behind it later. */
	readonly mountInterface?: (ui: SharedInterface) => void;
	/** The session was unloaded: the next load starts from the host's transports, without the old extensions' ones. */
	readonly renewProviders?: () => void;
	/** Runs work of this client in its provider scope, for work that does not start in one of its own calls. */
	readonly run?: <T>(action: () => T) => T;
	/** What the host itself needs the loaded session for, or undefined. The pane's draft is kept by the client. */
	readonly heldBy?: () => string | undefined;
	/**
	 * Ask the attached pane a question (an extension asking to confirm or to choose). The promise waits
	 * for the pane's answer; it is refused when no pane is attached.
	 */
	requestUI(question: SharedUiQuestion): Promise<SharedUiAnswer>;
}

/** A question the host session asks the pane. */
export type SharedUiQuestion =
	| { readonly method: "confirm"; readonly title: string; readonly message?: string }
	| { readonly method: "select"; readonly title: string; readonly options: readonly string[] }
	| { readonly method: "input"; readonly title: string; readonly prefill?: string };

/** A question with the id the pane answers it by. */
export type SharedUiRequest = SharedUiQuestion & { readonly id: string };

/** The pane's answer to a question. */
export type SharedUiAnswer = { readonly confirmed: boolean } | { readonly index: number } | { readonly text: string };

/** A command the pane can run in the host session. */
export interface SharedCommand {
	readonly name: string;
	readonly description?: string;
	readonly argumentHint?: string;
}

/** The events an attachment receives: the session's events and the host's questions for the pane. */
export type SharedAttachmentEvent = AgentSessionEvent | { type: "ui_request"; request: SharedUiRequest };

/** Resident AgentSession or its lazy stand-in; disposal may await resource release. */
export type SharedHostedSession = Omit<AgentSession, "dispose"> & {
	dispose(): void | Promise<void>;
	/**
	 * Load and pin whatever a command needs before it runs (F8), and return the release of that pin.
	 * A direct session needs nothing; an idle-evicted stand-in loads the real session here and keeps it
	 * pinned, so an eviction queued behind the same load cannot take it between prepare and the mutation.
	 */
	readonly prepareCommand?: () => Promise<(() => void) | undefined>;
	/**
	 * True while the session appends entries only through an attachment's `prompt` (an idle-evicted stand-in).
	 * The host then reads no entry at attach unless a cursor is given: the end of the replay window is read
	 * when `missed` is first read or the first prompt starts, and the tail comes from `getEntryTail`.
	 */
	readonly appendsOnlyOnPrompt?: boolean;
	/** Id of the latest entry without reading the transcript, for a session with `appendsOnlyOnPrompt`. */
	readonly getEntryTail?: () => string | undefined;
	/** Number of entries without reading the transcript, for a session with `appendsOnlyOnPrompt`. */
	readonly getEntryCount?: () => number;
};

export interface SharedClientRegistration extends SharedClientCredentials {
	/** Forget the opener's plan only after the writer was verifiably disposed. */
	readonly onReleased?: () => void;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Create the client's session. Its SessionManager must use `context.cwd`. */
	open(context: SharedClientContext): Promise<SharedHostedSession>;
}

export interface SharedAttachOptions {
	/** Id of the last entry the client has. `missed` then holds every later entry. */
	readonly after?: string;
}

type SharedDraft = ReturnType<Editor["snapshotDraft"]>;

/** A pane's connection to a seat's own interface. */
export interface SharedInterfaceConnection {
	stop(): void;
	/** Repaint in full, for a transport that dropped output. */
	redraw(): void;
}

/** What a seat's interface needs from the host for one pane. */
export interface SharedInterfacePane {
	readonly terminal: Terminal;
	/** Disconnects the pane: its user quit. */
	readonly leave: () => void;
	/** Ask this relay (not the TUI) for consent, then save the editor and relinquish this writer. */
	readonly reopen?: (
		model: string,
		child: boolean,
		prepare: () => Promise<{ id: string; name?: string }>,
	) => Promise<boolean>;
	/** The end of the chat, for a seat that was never loaded in this host and so has no last screen. */
	readonly messages: () => readonly AgentMessage[];
	/** Loads the session if the host unloaded it, and keeps it loaded until the returned release is called. Counts as use. */
	readonly wake: () => Promise<() => void>;
}

/** A seat's own interface. It belongs to the seat: it outlives every pane, and an unload of the session. */
export interface SharedInterface {
	/** An unanswered dialog belongs to this process, even with no pane attached. */
	readonly pendingDialog?: boolean;
	/** Preserve only the ordinary editor, never a reply to a question. */
	saveDraft?(): void;
	connect(pane: SharedInterfacePane): SharedInterfaceConnection;
	/**
	 * The session is about to go. "quit": for good. "reload": unloaded while idle, so drop everything but leave the
	 * last screen on the pane; the next key wakes the seat.
	 */
	release(reason: "quit" | "reload"): void;
	/** What an unload would lose, or undefined. */
	heldBy(): string | undefined;
}

export interface SharedAttachment {
	/** A writer-scoped view of the registration's draft, invalidated on detach. */
	draftKey?(): { snapshot: SharedDraft | undefined } | undefined;
	/** Writer-scoped reply drafts for the host's unanswered questions, invalidated on detach. */
	replyDrafts?():
		| {
				get(requestId: string): SharedDraft | undefined;
				set(requestId: string, draft: SharedDraft | undefined): void;
		  }
		| undefined;
	readonly clientId: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	/** Connect a terminal to the seat's own interface. Absent when the session came without one. */
	readonly present?: (
		terminal: Terminal,
		leave: () => void,
		reopen?: SharedInterfacePane["reopen"],
	) => SharedInterfaceConnection;
	/** Entries after `options.after` up to attach time (all when no cursor), read on each access. */
	readonly missed: readonly SessionEntry[];
	subscribe(listener: (event: SharedAttachmentEvent) => void): () => void;
	/** Copy all messages, or just the last limit messages for a bounded redraw. */
	messages(limit?: number): readonly AgentMessage[];
	prompt(text: string): Promise<void>;
	/** The commands the host session accepts from this pane (F8). Synchronous: it crosses no await, so a stale attachment cannot act here. */
	commands(): readonly SharedCommand[];
	/** Run a command line ("/name relay") in the host session (F8). */
	command(text: string): Promise<void>;
	/** Stop the running turn (F8). */
	abort(): Promise<void>;
	/** Answer a question the host asked this pane (F8). */
	answer(requestId: string, answer: SharedUiAnswer): void;
	/** Id of the latest entry: the cursor for the next attach. */
	cursor(): string | undefined;
	/** Stop delivery and refuse further input. Returns the cursor. The session keeps running. */
	detach(): string | undefined;
}

interface AttachmentState {
	readonly listeners: Set<(event: SharedAttachmentEvent) => void>;
	/** Events from attach until the first subscribe, so none fall between replay and live delivery. */
	buffer?: SharedAttachmentEvent[];
	overflowed: boolean;
	/** The tail at detach (or host close); a detached handle reports this, never a newer owner's tail. */
	cursor?: string;
}

/** A question the pane has not answered yet, with the reply it typed and has not sent. */
interface PendingUi {
	readonly request: SharedUiRequest;
	readonly resolve: (answer: SharedUiAnswer) => void;
	readonly reject: (error: Error) => void;
	draft?: SharedDraft;
}

interface HostedClient {
	readonly onReleased?: () => void;
	draft?: SharedDraft;
	inputs: number;
	reloadState: "ready" | "reloading" | "failed";
	readonly run: <T>(action: () => T) => T;
	/** Removes this seat's private scratch root; a no-op when the host gives seats none. */
	readonly releaseScratch: () => void;
	/** Set, before any await, when the host starts releasing this client: from then on it can be neither attached nor released again. */
	releasing?: Promise<void>;
	readonly secretDigest: Buffer;
	readonly context: SharedClientContext;
	readonly session: SharedHostedSession;
	readonly unsubscribe: () => void;
	/** The questions the pane has not answered yet (F8). */
	readonly pendingUI: Map<string, PendingUi>;
	/** The seat's own interface, when its session came with one. */
	readonly ui: SharedInterface | undefined;
	current?: AttachmentState;
}

export interface SharedSessionHostOptions {
	/** Pilot seats have their own legacy transport registrations, including across reattach. */
	isolateApiProviders?: boolean;
	/** A listener threw. Delivery to other listeners and the session's run continue. */
	onListenerError?: (clientId: string, error: unknown) => void;
	/** A seat was released; its scratch root is LEFT in place (the host never removes one). `note` names a failure to record the release. */
	onScratchLeft?: (clientId: string, root: string, note?: string) => void;
	/**
	 * Host-owned absolute directory (created 0700 if missing) under which every seat gets its own private scratch root. The root
	 * is published as TMPDIR, PI_SCRATCH_DIR and PI_ARTIFACT_ROOT in that seat's env and in the env of the tools it spawns, and is
	 * recorded in `<parent>/ledger.jsonl` and NEVER removed by the host (marked "released" when the seat is released). The host's own
	 * process.env is never written. Distinct roots, not a security boundary: two seats of one OS user can still read each other's roots. Unset: seats keep the
	 * env their pane sent.
	 */
	seatScratchParent?: string;
}

const EVENT_BUFFER_LIMIT = 10_000;
/** Compared against when the client id is unknown, so both refusals do the same work. */
const UNKNOWN_CLIENT_DIGEST = randomBytes(32);

/**
 * The commands the host runs itself, without a TUI (F8). The extension, skill and template commands
 * come from the session; this list is what a pane can always ask for.
 */
const HOST_COMMANDS: readonly SharedCommand[] = [
	{ name: "name", description: "Set the session name", argumentHint: "<name>" },
	{ name: "thinking", description: "Set the thinking level", argumentHint: "<level>" },
	{ name: "abort", description: "Stop the running turn" },
	{ name: "reload", description: "Reload extensions, skills, prompts, themes and context files" },
	{ name: "compact", description: "Compact the session context", argumentHint: "[instructions]" },
];

/**
 * Why a built-in of the interactive pane cannot run in a hosted session. A pane gets this refusal
 * instead of the model receiving the command as text: a selector, a new session, a credential flow, an
 * external write, or the pane's own TUI is what the command needs.
 */
const REFUSED_BUILTINS: Readonly<Record<string, string>> = {
	settings: "it needs the settings selector",
	model: "it needs the model selector",
	tree: "it needs the session tree selector",
	"scoped-models": "it needs the models selector",
	export: "it writes a file and reports a path the host cannot show a pane",
	import: "it replaces the session, which would break this attachment",
	share: "it publishes a session artifact",
	bug: "it files an issue with the Pi developers",
	copy: "it copies to the pane's own clipboard",
	session: "it shows session info the host cannot show a pane",
	changelog: "it shows changelog text the host cannot show a pane",
	hotkeys: "it lists the pane's own keybindings",
	fork: "it creates a new session",
	clone: "it creates a new session",
	trust: "it needs the trust selector",
	login: "it runs a credential flow",
	logout: "it runs a credential flow",
	new: "it starts a new session, which would break this attachment",
	resume: "it resumes another session, which would break this attachment",
	quit: "it quits the pane, not the shared session",
};

const HOST_COMMAND_NAMES: ReadonlySet<string> = new Set(HOST_COMMANDS.map((command) => command.name));
const BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));

/** The name and the arguments of a command line ("/name relay"). */
function parseCommand(text: string): { name: string; args: string } {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) throw new Error(`Not a command: ${text}`);
	const body = trimmed.slice(1);
	const space = body.search(/\s/);
	return space < 0 ? { name: body, args: "" } : { name: body.slice(0, space), args: body.slice(space + 1).trim() };
}

/**
 * Run a command line in the host session (F8). A host command runs here; an extension, skill or template
 * command is dispatched by the session itself, which knows its own commands.
 */
async function runHostCommand(session: SharedHostedSession, text: string): Promise<void> {
	const { name, args } = parseCommand(text);
	switch (name) {
		case "name":
			session.setSessionName(args);
			return;
		case "thinking": {
			const levels = session.getAvailableThinkingLevels();
			if (!levels.includes(args as (typeof levels)[number]))
				throw new Error(`Unknown thinking level: ${args || "(none)"}`);
			session.setThinkingLevel(args as (typeof levels)[number]);
			return;
		}
		case "abort":
			await session.abort();
			return;
		case "reload":
			await session.reload();
			return;
		case "compact":
			// The session's own compaction. Its events reach the pane through the attachment's subscription.
			await session.compact(args || undefined);
			return;
		default: {
			// A built-in the host does not run is refused, never prompted: the model must not receive a
			// command as text. An extension, skill or template command is still dispatched by the session.
			if (BUILTIN_COMMAND_NAMES.has(name) && !HOST_COMMAND_NAMES.has(name)) {
				const reason = REFUSED_BUILTINS[name] ?? "it is a built-in of the interactive pane";
				throw new Error(`/${name} is not available in a hosted session: ${reason}`);
			}
			await session.prompt(text.trim());
		}
	}
}

function digest(secret: string): Buffer {
	return createHash("sha256").update(secret).digest();
}

/** An independent copy: what a presentation receives must not alias host-owned session state. */
function copy<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		// Events can carry non-cloneable values (functions); their data part is JSON.
		return JSON.parse(JSON.stringify(value)) as T;
	}
}

/** Id of the latest entry. A deferred session answers it without reading its transcript (PORT-HARDEN F6). */
function tailOf(session: SharedHostedSession): string | undefined {
	return session.appendsOnlyOnPrompt ? session.getEntryTail?.() : session.sessionManager.getEntries().at(-1)?.id;
}

// Only sessions started here owe a quit event. Do not retain them or touch cold stand-ins.
const started = new WeakMap<SharedHostedSession, () => void>();

/** The interface to tell when a session goes. */
const interfaces = new WeakMap<SharedHostedSession, SharedInterface>();

/**
 * Give a session the seat's own interface, and wait until `start` has started it. The interface starts the session's
 * extensions, so this belongs to opening the session: no prompt may run before the guards among them are up, and a
 * session can be loaded to go on with a turn while no pane is there.
 */
export async function mountSharedInterface(
	context: SharedClientContext,
	session: AgentSession,
	assertOwner: () => void,
	ui: SharedInterface,
	start: () => Promise<void>,
): Promise<void> {
	started.set(session, assertOwner);
	interfaces.set(session, ui);
	context.mountInterface?.(ui);
	try {
		await start();
	} catch (error) {
		return rejectSharedSession(session, error);
	}
}

export async function bindSharedExtensions(session: AgentSession, assertOwner: () => void): Promise<void> {
	started.set(session, assertOwner);
	try {
		await session.bindExtensions({});
	} catch (error) {
		// Resource discovery can fail after session_start, before the host owns the session.
		return rejectSharedSession(session, error);
	}
}

/** A stand-in answers for the session behind it: the owner is checked at attach even while nothing is loaded. */
export function adoptOwnerCheck(standIn: SharedHostedSession, session: AgentSession): void {
	const assertOwner = started.get(session);
	if (assertOwner) started.set(standIn, assertOwner);
}

/**
 * AgentSession.dispose invalidates contexts but does not notify extensions to release them. An unloaded
 * session is loaded again by this process, which is what "reload" means to an extension.
 */
export async function disposeSharedSession(
	session: SharedHostedSession,
	reason: "quit" | "reload" = "quit",
): Promise<void> {
	try {
		// Before the shutdown event, so extension cleanup cannot repaint a screen that is gone.
		interfaces.get(session)?.release(reason);
		interfaces.delete(session);
		if (started.delete(session) && session.extensionRunner?.hasHandlers("session_shutdown")) {
			await session.extensionRunner.emit({ type: "session_shutdown", reason });
		}
	} finally {
		await session.dispose();
	}
}

class UnconfirmedSessionRelease extends AggregateError {}

/** An open that failed after construction must finish cleanup before another writer can start. */
async function rejectSharedSession(session: SharedHostedSession, reason: unknown): Promise<never> {
	try {
		if (session.isIdle === false) await session.abort();
		await disposeSharedSession(session);
	} catch (error) {
		throw new UnconfirmedSessionRelease([reason, error], "Shared session release could not be confirmed");
	}
	throw reason;
}

export class SharedSessionHost {
	private readonly options: SharedSessionHostOptions;
	private readonly clients = new Map<string, HostedClient>();
	private readonly registering = new Set<string>();
	private readonly failedReleases = new Map<string, UnconfirmedSessionRelease>();
	private readonly pending = new Set<Promise<unknown>>();
	private closed = false;
	private closing: Promise<void> | undefined;

	private readonly scratchParent: string | undefined;

	constructor(options: SharedSessionHostOptions = {}) {
		this.options = options;
		this.scratchParent = options.seatScratchParent ? ensurePrivateDirectory(options.seatScratchParent) : undefined;
	}

	/** Registers a client and opens its session. Resolves to the session id. */
	async register(registration: SharedClientRegistration): Promise<string> {
		const { clientId, secret, cwd } = registration;
		if (this.closed) throw new Error("Shared host is closed");
		if (!clientId || !secret || !cwd) throw new Error("Shared client registration needs clientId, secret and cwd");
		if (this.failedReleases.has(clientId)) throw new Error("Shared session release could not be confirmed");
		if (this.clients.has(clientId) || this.registering.has(clientId))
			throw new Error(`Shared client ${clientId} is already registered`);
		this.registering.add(clientId);
		const running = this.registerNow(registration);
		this.pending.add(running);
		try {
			return await running;
		} catch (error) {
			if (error instanceof UnconfirmedSessionRelease) this.failedReleases.set(clientId, error);
			throw error;
		} finally {
			this.pending.delete(running);
			this.registering.delete(clientId);
		}
	}

	private async registerNow(registration: SharedClientRegistration): Promise<string> {
		const { clientId, secret, cwd } = registration;
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries(registration.env)) if (value !== undefined) env[key] = value;
		const scratchParent = this.scratchParent;
		const scratchRoot = scratchParent ? createRecordedSeatScratch(scratchParent, clientId) : undefined;
		// The seat's own root replaces whatever the pane sent: a pane's TMPDIR names the pane's machine, not this host.
		if (scratchRoot) for (const key of SEAT_SCRATCH_ENV_KEYS) env[key] = scratchRoot.root;
		Object.freeze(env);
		// The root is never removed here: the release is recorded and the root is left (a failure to record is reported, not fatal).
		const dropScratch = (): void => {
			if (!scratchParent || !scratchRoot) return;
			let note: string | undefined;
			try {
				recordSeatScratch(scratchParent, scratchRoot, "released");
			} catch (error) {
				note = `release not recorded: ${(error as Error).message}`;
			}
			this.options.onScratchLeft?.(clientId, scratchRoot.root, note);
		};
		let sessionId: string | undefined;
		const spawnHook: BashSpawnHook = (spawn) => {
			const sessionEnv = Object.fromEntries(
				SESSION_ENV_KEYS.filter((key) => spawn.env[key] !== undefined).map((key) => [key, spawn.env[key]]),
			);
			// The host knows the session even when the tool runs without an extension context.
			if (sessionId) sessionEnv.PI_SESSION_ID = sessionId;
			return { ...spawn, env: { ...env, ...sessionEnv } };
		};
		const scope = this.options.isolateApiProviders ? createApiProviderScope() : undefined;
		const run = scope?.run ?? (<T>(action: () => T) => action());
		let ui: SharedInterface | undefined;
		const context: SharedClientContext = Object.freeze({
			keepHostProviders: scope?.keepHostProviders,
			mountInterface: (mounted: SharedInterface) => {
				ui = mounted;
			},
			renewProviders: scope?.renew,
			run,
			heldBy: () => this.heldBy(clientId),
			clientId,
			cwd,
			env,
			spawnHook,
			requestUI: (question: SharedUiQuestion) => this.askUI(clientId, question),
		});
		// Keep the one-shot registration out of the long-lived spawn and event closures.
		let session: SharedHostedSession;
		try {
			session = await run(registration.open.bind(registration, context));
		} catch (error) {
			dropScratch();
			throw error;
		}
		sessionId = session.sessionManager.getSessionId();
		const owner = [...this.clients.values()].find((client) => client.session.sessionId === sessionId);
		const refusal = this.closed
			? "Shared host is closed"
			: owner
				? `Session ${sessionId} already has a writer`
				: session.sessionManager.getCwd() !== cwd
					? `Shared client ${clientId} session cwd mismatch`
					: undefined;
		if (refusal) {
			try {
				return await run(() => rejectSharedSession(session, new Error(refusal)));
			} finally {
				dropScratch();
			}
		}
		const hosted: HostedClient = {
			inputs: 0,
			reloadState: "ready",
			run,
			releaseScratch: dropScratch,
			onReleased: registration.onReleased,
			secretDigest: digest(secret),
			context,
			session,
			unsubscribe: run(() => session.subscribe((event) => this.deliver(hosted, event))),
			pendingUI: new Map(),
			ui,
		};
		this.clients.set(clientId, hosted);
		return session.sessionManager.getSessionId();
	}

	/** Why a client's session must stay loaded: something waits in this host that only the loaded session can finish. */
	private heldBy(clientId: string): string | undefined {
		const hosted = this.clients.get(clientId);
		if (!hosted) return "the client is not registered yet";
		if (hosted.releasing) return "the client is being released";
		if (hosted.inputs > 0) return "input is being handled";
		if (hosted.pendingUI.size > 0) return "a question waits for the pane";
		if (hosted.reloadState !== "ready") return "a reload is running or has failed";
		return hosted.ui?.heldBy();
	}

	/** Live, not the reason for the last idle-unload refusal. Never expose the question or its draft. */
	hasPendingDialog(clientId: string): boolean {
		const client = this.clients.get(clientId);
		return client !== undefined && (client.pendingUI.size > 0 || client.ui?.pendingDialog === true);
	}

	saveDraft(clientId: string): void {
		const client = this.clients.get(clientId);
		if (client && !this.hasPendingDialog(clientId)) client.run(() => client.ui?.saveDraft?.());
	}

	/** Whether a client currently has an attachment. */
	isAttached(clientId: string): boolean {
		const client = this.clients.get(clientId);
		return client?.current !== undefined || client?.releasing !== undefined;
	}

	private deliver(hosted: HostedClient, event: SharedAttachmentEvent): void {
		const state = hosted.current;
		if (!state || state.overflowed) return;
		if (state.buffer) {
			if (state.buffer.length < EVENT_BUFFER_LIMIT) state.buffer.push(copy(event));
			else {
				state.buffer = undefined;
				state.overflowed = true;
			}
			return;
		}
		if (state.listeners.size === 0) return;
		const delivered = copy(event);
		for (const listener of state.listeners) {
			try {
				listener(delivered);
			} catch (error) {
				this.options.onListenerError?.(hosted.context.clientId, error);
			}
		}
	}

	/**
	 * Ask the attached pane a question (F8). The question travels on the attachment's event stream; the
	 * pane answers it by id. A question asked without a pane is refused, never left waiting.
	 */
	private askUI(clientId: string, question: SharedUiQuestion): Promise<SharedUiAnswer> {
		const hosted = this.clients.get(clientId);
		const state = hosted?.current;
		if (!hosted || !state) return Promise.reject(new Error("Shared client is detached"));
		if (state.overflowed) return Promise.reject(new Error("Shared client event buffer overflowed"));
		const request: SharedUiRequest = { ...question, id: randomBytes(8).toString("hex") };
		return new Promise<SharedUiAnswer>((resolve, reject) => {
			hosted.pendingUI.set(request.id, { request, resolve, reject });
			this.deliver(hosted, { type: "ui_request", request });
		});
	}

	/** A question the pane will never answer is refused, not left waiting. */
	private refusePendingUI(hosted: HostedClient, reason: string): void {
		for (const pending of hosted.pendingUI.values()) pending.reject(new Error(reason));
		hosted.pendingUI.clear();
	}

	attach(credentials: SharedClientCredentials, options: SharedAttachOptions = {}): SharedAttachment {
		if (this.closed) throw new Error("Shared host is closed");
		const hosted = this.clients.get(credentials.clientId);
		const matches = timingSafeEqual(hosted?.secretDigest ?? UNKNOWN_CLIENT_DIGEST, digest(credentials.secret));
		// Same refusal and the same work for an unknown client and a wrong secret.
		if (!hosted || !matches) throw new Error("Shared client identity refused");
		// A client that is being released can never be attached: its session is about to be disposed and its scratch root removed.
		if (hosted.releasing) throw new Error(`Shared client ${credentials.clientId} is being released`);
		if (hosted.current) throw new Error(`Shared client ${credentials.clientId} is already attached`);
		const { session, context, run } = hosted;
		// An assignment may have changed since the opener checked it and issued the grant.
		try {
			started.get(session)?.();
		} catch (error) {
			// A question this pane can never answer is refused, not left waiting.
			this.refusePendingUI(hosted, "Shared client assignment refused");
			throw error;
		}
		// PORT-HARDEN F6: a session that appends only through an attachment's prompt (an evicted stand-in) is
		// read by nobody at attach unless a cursor is given. After a restart, 50 panes attaching at once
		// parsed 50 transcripts for a replay that the thin presentation never reads.
		let start = 0;
		let end: number | undefined;
		if (options.after !== undefined) {
			const entries = session.sessionManager.getEntries();
			const index = entries.findIndex((entry) => entry.id === options.after);
			if (index < 0) throw new Error(`Shared client ${credentials.clientId} sent an unknown cursor`);
			start = index + 1;
			end = entries.length;
		} else if (session.appendsOnlyOnPrompt !== true) {
			// Fix the live boundary without copying the transcript just to count it.
			end = session.sessionManager.getEntryCount?.() ?? session.sessionManager.getEntries().length;
		}
		// Replay boundary and live delivery start in the same synchronous step: no event falls between them.
		// Entries are append-only, so [start, end) is read on demand and not retained by the attachment.
		// A deferred session gets its boundary when replay or the first prompt needs it: nothing else appends.
		const boundary = () => {
			if (end === undefined) end = session.getEntryCount?.() ?? session.sessionManager.getEntries().length;
			return end;
		};
		const state: AttachmentState = { listeners: new Set(), buffer: [], overflowed: false };
		hosted.current = state;
		const attached = () => hosted.current === state;
		// Questions the previous pane left unanswered are asked again, in order, with their typed replies.
		for (const pending of hosted.pendingUI.values()) {
			this.deliver(hosted, { type: "ui_request", request: pending.request });
		}
		// Only a reload is exclusive, and only on this seat. Other seats never wait for it.
		const input = async (reload: boolean, action: () => Promise<void>) => {
			if (this.closed || !attached()) throw new Error("Shared client is detached");
			if (hosted.reloadState === "reloading") throw new Error("Session reload in progress");
			if (reload) {
				if (!this.options.isolateApiProviders)
					throw new Error("Hosted reload requires an isolated provider registry");
				if (hosted.inputs || session.isStreaming || session.isCompacting)
					throw new Error("Wait for the current operation before reloading");
				hosted.reloadState = "reloading";
			} else if (hosted.reloadState === "failed") {
				throw new Error("Session reload failed; retry /reload before sending input");
			}
			hosted.inputs++;
			try {
				await run(action);
				if (reload) hosted.reloadState = "ready";
			} catch (error) {
				if (reload) hosted.reloadState = "failed";
				throw error;
			} finally {
				hosted.inputs--;
			}
		};
		const tail = () => tailOf(session);
		const { ui } = hosted;
		const host = this;
		const draft = {
			get snapshot() {
				return !host.closed && attached() ? hosted.draft : undefined;
			},
			set snapshot(value: SharedDraft | undefined) {
				if (host.closed || !attached()) throw new Error("Shared client is detached");
				hosted.draft = value;
			},
		};
		const replies = {
			get: (requestId: string) => (!host.closed && attached() ? hosted.pendingUI.get(requestId)?.draft : undefined),
			set: (requestId: string, value: SharedDraft | undefined) => {
				if (host.closed || !attached()) throw new Error("Shared client is detached");
				const pending = hosted.pendingUI.get(requestId);
				if (!pending) throw new Error("Unknown or already answered request");
				pending.draft = value;
			},
		};
		return {
			clientId: context.clientId,
			sessionId: session.sessionId,
			cwd: context.cwd,
			env: context.env,
			present:
				ui &&
				((terminal, leave, reopen) => {
					if (this.closed || !attached()) throw new Error("Shared client is detached");
					// The interface follows the session itself. Nobody reads this attachment's events, so keep none.
					state.buffer = undefined;
					const wake = async () => (await session.prepareCommand?.()) ?? (() => {});
					const messages = () => session.messages.slice(-20);
					return ui.connect({ terminal, leave, messages, wake, reopen });
				}),
			draftKey: () => (!this.closed && attached() ? draft : undefined),
			replyDrafts: () => (!this.closed && attached() ? replies : undefined),
			get missed() {
				return copy(session.sessionManager.getEntries().slice(start, boundary()));
			},
			subscribe(listener) {
				if (!attached()) throw new Error("Shared client is detached");
				if (state.overflowed) throw new Error("Shared client event buffer overflowed; reattach with your cursor");
				state.listeners.add(listener);
				const buffered = state.buffer;
				state.buffer = undefined;
				for (const event of buffered ?? []) listener(event);
				return () => state.listeners.delete(listener);
			},
			messages: (limit) => {
				if (limit === undefined) return copy(session.messages);
				if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid message limit");
				return limit === 0 ? [] : copy(session.messages.slice(-limit));
			},
			prompt: async (text) => {
				// The replay window closes before input can append to it.
				boundary();
				await input(false, () => session.prompt(text));
			},
			commands: () => [
				...HOST_COMMANDS,
				...run(() => session.getCommands()).map((command) => ({
					name: command.name,
					description: command.description,
				})),
			],
			command: async (text) => {
				boundary();
				await input(parseCommand(text).name === "reload", async () => {
					const release = await session.prepareCommand?.();
					try {
						if (this.closed || !attached()) throw new Error("Shared client is detached");
						await runHostCommand(session, text);
					} finally {
						release?.();
					}
				});
			},
			abort: async () => {
				if (this.closed || !attached()) throw new Error("Shared client is detached");
				await run(() => session.abort());
			},
			answer: (requestId, answer) => {
				if (this.closed || !attached()) throw new Error("Shared client is detached");
				const pending = hosted.pendingUI.get(requestId);
				if (!pending) throw new Error("Unknown or already answered request");
				hosted.pendingUI.delete(requestId);
				pending.resolve(answer);
			},
			cursor: () => (attached() ? tail() : state.cursor),
			detach() {
				// A stale detach from an earlier attachment cannot release a newer one.
				if (attached()) {
					state.cursor = tail();
					hosted.current = undefined;
					// Unanswered questions stay with the client; the next pane is asked again.
					if (hosted.inputs === 0 && hosted.reloadState === "ready" && session.isIdle) {
						session.sessionManager.releaseEntryIndex?.();
					}
				}
				state.listeners.clear();
				state.buffer = undefined;
				return state.cursor;
			},
		};
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		this.closing = this.closeNow();
		return this.closing;
	}

	/**
	 * Releases ONE client: its session is disposed and its scratch root removed (or left, with the reason, while a process holds it).
	 * Nothing else is touched. Refused while a pane is attached.
	 */
	async unregister(clientId: string): Promise<void> {
		const hosted = this.clients.get(clientId);
		if (!hosted) throw new Error(`Shared client ${clientId} is not registered`);
		if (hosted.releasing) return hosted.releasing; // a release is under way: same outcome, not a second one
		if (hosted.current) throw new Error(`Shared client ${clientId} is attached; detach it first`);
		await this.releaseClient(clientId, hosted);
	}

	/**
	 * Releases a client that has no pane and nothing left to do, as a standalone pi ends with its pane.
	 * Resolves to undefined, or to the reason why the client stays.
	 */
	async releaseIdle(clientId: string): Promise<string | undefined> {
		const hosted = this.clients.get(clientId);
		if (!hosted) return undefined;
		const held = hosted.current ? "a pane is attached" : (this.heldBy(clientId) ?? hosted.session.unrecordedState);
		if (held === undefined) await this.releaseClient(clientId, hosted);
		return held;
	}

	/**
	 * The one release of a client. `releasing` is set synchronously, before the first await, so an attach or a second release that
	 * arrives while this one waits sees it. The promise is kept when it rejects: the client stays RELEASING (never attachable
	 * again) and every caller gets that same outcome. The host does not retry a failed release.
	 */
	private releaseClient(clientId: string, hosted: HostedClient): Promise<void> {
		hosted.releasing ??= (async () => {
			this.refusePendingUI(hosted, "Shared client is released");
			// An unloaded session is not there to tell its interface.
			hosted.ui?.release("quit");
			await hosted.run(async () => {
				hosted.unsubscribe();
				await hosted.session.waitForIdle();
				await disposeSharedSession(hosted.session);
			});
			hosted.draft = undefined;
			// Only after the session is released: a tool of this seat may still have been writing into its root.
			hosted.releaseScratch();
			this.clients.delete(clientId);
			hosted.onReleased?.();
		})();
		return hosted.releasing;
	}

	private async closeNow(): Promise<void> {
		await Promise.allSettled(this.pending);
		const failures: unknown[] = [...this.failedReleases.values()];
		for (const [clientId, hosted] of this.clients) {
			try {
				if (hosted.current) {
					hosted.current.cursor = tailOf(hosted.session);
					hosted.current = undefined;
				}
				await this.releaseClient(clientId, hosted);
			} catch (error) {
				// Unknown release is not success. Still drain the other clients.
				failures.push(error);
			}
		}
		if (failures.length > 0) throw new AggregateError(failures, "Shared host release could not be confirmed");
	}
}
