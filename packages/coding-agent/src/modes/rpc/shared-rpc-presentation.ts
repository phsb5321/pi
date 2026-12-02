// Resident RPC presentation for an authenticated existing shared host, not a listener or scheduler.
import type { AgentSessionRuntimeDiagnostic } from "../../core/agent-session-services.ts";
import type { SharedPresentationIdentity, SharedSeatEngine } from "../../core/shared-session-engine-factory.ts";
import type { Theme } from "../interactive/theme/theme.ts";
import { serializeJsonLine } from "./jsonl.ts";
import { bindRpcSession, type RpcSessionBinding } from "./rpc-mode.ts";
import type { RpcCommand } from "./rpc-types.ts";
import type { SharedPromptEffects } from "./shared-prompt-effects.ts";

export interface SharedRpcPeer {
	writeLine(line: string): void;
	waitForOutput(): Promise<void>;
	attachInput(onLine: (line: string) => void, onDisconnect: () => void): () => void;
}

export interface SharedRpcPresentationOptions {
	/** The existing host must authenticate the route before providing this identity. */
	identity: SharedPresentationIdentity;
	peer: SharedRpcPeer;
	getTheme(): Theme;
	reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void;
	/** Existing host's per-command admission; this is not a provider invocation fence. */
	authorizeCommand(command: RpcCommand): undefined | (() => void) | Promise<undefined | (() => void)>;
	promptEffects: SharedPromptEffects;
	onShutdownRequested(): void;
}

export interface SharedRpcPresentation {
	/** Bind a replacement physical connection only after the prior connection has settled. */
	reconnect(identity: SharedPresentationIdentity, peer: SharedRpcPeer): void;
	/** Host-only: authorize new work after independently reconciling transcript and draft. */
	confirmResync(peer: SharedRpcPeer): void;
	/** Ends this logical presentation only when explicitly requested by its owner and quiescent. */
	close(): Promise<void>;
}

interface Connection {
	peer: SharedRpcPeer;
	resyncRequired: boolean;
	detachInput?: () => void;
}

const boundEngines = new WeakSet<SharedSeatEngine>();

/**
 * One extension binding and one native presentation per resident engine.
 * Physical connection loss does not dispose, abort, park or rebind the engine.
 * An interrupted turn/dialog must settle before reconnect; no automatic replay.
 */
export async function bindSharedRpcPresentation(
	engine: SharedSeatEngine,
	options: SharedRpcPresentationOptions,
): Promise<SharedRpcPresentation> {
	if (boundEngines.has(engine)) throw new Error("Shared RPC engine is already bound");
	const identity = { ...options.identity };
	const attachment = engine.attach(identity);
	boundEngines.add(engine);
	let connection: Connection | undefined;
	let receive: ((line: string) => void) | undefined;
	let binding: RpcSessionBinding | undefined;
	let closed = false;

	function disconnect(current: Connection): void {
		if (connection !== current) return;
		connection = undefined;
		try {
			current.detachInput?.();
		} catch {
			options.reportDiagnostics([
				{ type: "error", message: "Shared RPC peer detach failed; stale input is fenced" },
			]);
		}
	}

	function connect(peer: SharedRpcPeer, resyncRequired: boolean): void {
		const current: Connection = { peer, resyncRequired };
		connection = current;
		try {
			const detach = peer.attachInput(
				(line) => {
					if (connection === current) receive?.(line);
				},
				() => disconnect(current),
			);
			current.detachInput = detach;
			if (connection !== current) detach();
		} catch (error) {
			disconnect(current);
			throw error;
		}
	}

	function writeLine(line: string): void {
		const current = connection;
		if (!current) return;
		try {
			current.peer.writeLine(line);
		} catch {
			disconnect(current);
		}
	}

	const session = attachment.session;
	// Session replacement cannot silently move a writer-owned engine to another transcript.
	const denyReplacement = async (): Promise<never> => {
		throw new Error("Resident session requires host-owned writer transfer");
	};

	// Keep the logical endpoint bound even if the first physical connection fails.
	// A partial extension startup is uncertain and must not be replayed automatically.
	binding = await bindRpcSession(
		{
			session,
			newSession: denyReplacement,
			switchSession: denyReplacement,
			fork: denyReplacement,
			setRebindSession: () => {},
			takeUnreportedDiagnostics: () => [],
		},
		{
			writeLine,
			async waitForOutput() {
				const current = connection;
				if (!current) return;
				try {
					await current.peer.waitForOutput();
				} catch {
					disconnect(current);
				}
			},
			attachDuringStartup: true,
			residentOwner: { requestShutdown: options.onShutdownRequested },
			getTheme: options.getTheme,
			reportDiagnostics: options.reportDiagnostics,
			attachInput(onLine) {
				receive = onLine;
				connect(options.peer, false);
				// Physical EOF is not logical RPC EOF; the resident engine stays bound.
				return () => {
					receive = undefined;
					if (connection) disconnect(connection);
				};
			},
			async authorizeCommand(command) {
				const current = connection;
				if (!current) throw new Error("Shared RPC presentation is disconnected");
				// The host must explicitly approve transitions at their owning boundary.
				// Keep this initial native port narrow; do not expose arbitrary replacement
				// or slash commands before their writer/extension lifecycle is qualified.
				switch (command.type) {
					case "get_state":
					case "get_history_page":
						break;
					case "get_messages":
					case "get_entries":
					case "get_last_assistant_text":
						throw new Error("Shared RPC history requires bounded get_history_page");
					case "get_session_stats":
						break;
					case "prompt":
						if (current.resyncRequired) throw new Error("Shared RPC reconnect requires host resync confirmation");
						if (command.message.trimStart().startsWith("/"))
							throw new Error("Resident session requires host-owned command transition");
						break;
					default:
						throw new Error("Command requires host-owned transition");
				}
				const assertHostAdmission = await options.authorizeCommand(command);
				return () => {
					if (connection !== current) throw new Error("Shared RPC connection changed during admission");
					if (command.type === "prompt" && current.resyncRequired)
						throw new Error("Shared RPC reconnect requires host resync confirmation");
					assertHostAdmission?.();
				};
			},
			beginPromptEffect(command) {
				const model = session.model;
				if (!model || !session.isIdle || session.pendingMessageCount !== 0)
					throw new Error("Shared prompt requires a settled resident session");
				return options.promptEffects.begin(
					identity,
					command,
					model.provider,
					model.id,
					session.sessionManager.getLeafId(),
				);
			},
			async shutdown(_exitCode, _signal, detachInput) {
				detachInput();
				attachment.detach();
				closed = true;
			},
		},
	);

	return {
		reconnect(next, peer) {
			if (closed || !binding || !binding.isQuiescent() || connection)
				throw new Error("Shared RPC presentation cannot reconnect while occupied or unsettled");
			if (
				next.roomId !== identity.roomId ||
				next.paneId !== identity.paneId ||
				next.terminalId !== identity.terminalId ||
				next.sessionId !== identity.sessionId
			)
				throw new Error("Shared RPC presentation identity mismatch");
			connect(peer, true);
			// Events missed while disconnected are not replayed; the frontend must
			// rebuild from the resident session's authoritative state/entries.
			writeLine(
				serializeJsonLine({ type: "shared_rpc_reconnected", sessionId: identity.sessionId, requiresResync: true }),
			);
		},
		confirmResync(peer) {
			const current = connection;
			if (
				closed ||
				!binding ||
				!binding.isQuiescent() ||
				!current ||
				current.peer !== peer ||
				!current.resyncRequired
			)
				throw new Error("Shared RPC resync confirmation does not match a settled connection");
			current.resyncRequired = false;
		},
		async close() {
			if (closed) return;
			if (!binding) throw new Error("Shared RPC presentation is not initialized");
			await binding.close();
		},
	};
}
