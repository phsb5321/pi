/** Session construction boundary for an existing shared host; not a daemon or scheduler. */
import type { AgentSession } from "./agent-session.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { type CreateAgentSessionOptions, createAgentSession } from "./sdk.ts";
import { SessionManager } from "./session-manager.ts";
import { SessionWriterCustody, type WriterTranscriptCheckpoint } from "./session-writer-custody.ts";
import type { SettingsManager } from "./settings-manager.ts";

export interface SharedPresentationIdentity {
	/** Native pane and terminal IDs are room-local, not fleet-global. */
	readonly roomId: string;
	readonly terminalId: string;
	readonly paneId: string;
	readonly sessionId: string;
}
export interface SharedPresentation {
	readonly session: AgentSession;
	detach(): void;
}

export type SharedSeatOptions = Omit<CreateAgentSessionOptions, "modelRuntime"> & {
	readonly seatId: string;
	readonly presentationIdentity?: SharedPresentationIdentity;
	readonly cwd: string;
	readonly agentDir: string;
	readonly model: NonNullable<CreateAgentSessionOptions["model"]>;
	readonly thinkingLevel: NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly resourceLoader: ResourceLoader;
	readonly createModelRuntime: () => Promise<ModelRuntime>;
};

export type SharedPersistentSeatOptions = Omit<SharedSeatOptions, "sessionManager"> & {
	readonly sessionFile: string;
	readonly expectedSessionId: string;
	readonly flockPath: string;
};

export interface SharedSeatEngine {
	readonly seatId: string;
	readonly session: AgentSession;
	/** Attach the single native presentation without disposing the resident SDK session. */
	attach(identity: SharedPresentationIdentity): SharedPresentation;
	/** Trusted host only; requires an idle, detached persistent engine. */
	writerCheckpoint(): WriterTranscriptCheckpoint;
	/** Only an idle, detached engine with no pending messages may close. */
	close(): void;
}

/**
 * An in-process engine assembly seam. The existing host must own durable writer
 * custody and terminal attachment before passing a persistent SessionManager.
 * Never reuse a mutable provider registry or loader between sessions.
 */
export function createSharedSessionEngineFactory() {
	const activeSeats = new Set<string>();
	const activeSessions = new Set<string>();
	const activePresentations = new Set<string>();

	function presentationKeys(identity: SharedPresentationIdentity): string[] {
		return [
			JSON.stringify([identity.roomId, "terminal", identity.terminalId]),
			JSON.stringify([identity.roomId, "pane", identity.paneId]),
		];
	}
	const usedSessionState = new WeakSet<object>();
	const usedModelRuntimes = new WeakSet<ModelRuntime>();

	function assertAdmission(
		options: Pick<
			SharedSeatOptions,
			"seatId" | "presentationIdentity" | "cwd" | "agentDir" | "settingsManager" | "resourceLoader"
		>,
		sessionId: string,
	): void {
		const { seatId, presentationIdentity, settingsManager, resourceLoader } = options;
		if (!seatId || !options.cwd || !options.agentDir) throw new Error("Missing shared seat identity");
		if (
			presentationIdentity &&
			(!presentationIdentity.roomId ||
				!presentationIdentity.terminalId ||
				!presentationIdentity.paneId ||
				presentationIdentity.sessionId !== sessionId)
		)
			throw new Error("Invalid shared presentation identity");
		if (!sessionId || activeSeats.has(seatId) || activeSessions.has(sessionId))
			throw new Error("Shared seat or session is already owned");
		if (presentationIdentity && presentationKeys(presentationIdentity).some((key) => activePresentations.has(key)))
			throw new Error("Shared native presentation is already owned");
		if (usedSessionState.has(settingsManager) || usedSessionState.has(resourceLoader))
			throw new Error("Shared session state reuse");
	}

	async function open(options: SharedSeatOptions, custody?: SessionWriterCustody): Promise<SharedSeatEngine> {
		const {
			seatId,
			presentationIdentity,
			sessionManager,
			settingsManager,
			resourceLoader,
			createModelRuntime,
			...sdkOptions
		} = options;
		const sessionId = sessionManager.getSessionId();
		let reserved = false;
		const expectedPresentation = presentationIdentity && { ...presentationIdentity };
		const nativeKeys = expectedPresentation ? presentationKeys(expectedPresentation) : [];
		let session: AgentSession | undefined;
		try {
			if (sessionManager.getSessionFile() && !custody) {
				throw new Error("Persistent shared session requires writer custody");
			}
			if (sessionManager.getCwd() !== options.cwd) throw new Error("Shared session cwd mismatch");
			assertAdmission(options, sessionId);
			if (usedSessionState.has(sessionManager)) throw new Error("Shared session state reuse");
			const state = [sessionManager, settingsManager, resourceLoader];
			// Reserve before the first await, including while model runtime creation is pending.
			activeSeats.add(seatId);
			activeSessions.add(sessionId);
			for (const key of nativeKeys) activePresentations.add(key);
			reserved = true;
			for (const item of state) usedSessionState.add(item);
			const modelRuntime = await createModelRuntime();
			if (usedModelRuntimes.has(modelRuntime)) throw new Error("Shared mutable model runtime reuse");
			usedModelRuntimes.add(modelRuntime);
			const result = await createAgentSession({
				...sdkOptions,
				sessionManager,
				settingsManager,
				resourceLoader,
				modelRuntime,
			});
			session = result.session;
			if (
				result.modelFallbackMessage ||
				session.sessionId !== sessionId ||
				session.model?.provider !== options.model.provider ||
				session.model.id !== options.model.id ||
				session.thinkingLevel !== options.thinkingLevel
			) {
				throw new Error("Shared session identity or selected model changed");
			}
			const opened = session;
			let closed = false;
			let attachment: object | undefined;
			return {
				seatId,
				session: opened,
				attach(identity) {
					if (closed) throw new Error("Shared session is closed");
					if (
						!expectedPresentation ||
						identity.roomId !== expectedPresentation.roomId ||
						identity.sessionId !== expectedPresentation.sessionId ||
						identity.terminalId !== expectedPresentation.terminalId ||
						identity.paneId !== expectedPresentation.paneId
					)
						throw new Error("Shared presentation identity mismatch");
					if (attachment) throw new Error("Shared session already attached");
					const token = {};
					attachment = token;
					return {
						session: opened,
						detach() {
							// A stale detach from a prior attachment cannot release the new one.
							if (attachment === token) attachment = undefined;
						},
					};
				},
				writerCheckpoint() {
					if (closed || attachment || !opened.isIdle || opened.pendingMessageCount !== 0 || !custody)
						throw new Error("Writer checkpoint requires an idle detached persistent engine");
					return custody.checkpoint();
				},
				close() {
					if (closed) return;
					if (attachment) throw new Error("Shared presentation is still attached");
					if (!opened.isIdle || opened.pendingMessageCount !== 0)
						throw new Error("Shared session is not idle or has pending messages");
					opened.dispose();
					custody?.release();
					closed = true;
					activeSeats.delete(seatId);
					activeSessions.delete(sessionId);
					for (const key of nativeKeys) activePresentations.delete(key);
				},
			};
		} catch (error) {
			session?.dispose();
			custody?.release();
			if (reserved) {
				activeSeats.delete(seatId);
				activeSessions.delete(sessionId);
				for (const key of nativeKeys) activePresentations.delete(key);
			}
			throw error;
		}
	}
	return {
		open(options: SharedSeatOptions): Promise<SharedSeatEngine> {
			return open(options);
		},
		/** Acquire the transcript before reading it into the resident engine. */
		async openPersistent(
			options: SharedPersistentSeatOptions,
			/** Host-only admission, still under the exclusive descriptor, before SDK construction. */
			admit?: (manager: SessionManager, checkpoint: () => WriterTranscriptCheckpoint) => void,
		): Promise<SharedSeatEngine> {
			const { sessionFile, expectedSessionId, flockPath, ...seatOptions } = options;
			// Reject invalid native identity or already-used mutable state before any transcript I/O.
			// Acquisition and read are synchronous, so the subsequent reservation cannot interleave.
			assertAdmission(seatOptions, expectedSessionId);
			const custody = SessionWriterCustody.acquire(sessionFile, flockPath);
			let sessionManager: SessionManager;
			try {
				sessionManager = SessionManager.openWithWriterCustody(custody, expectedSessionId);
				admit?.(sessionManager, () => custody.checkpoint());
			} catch (error) {
				custody.release();
				throw error;
			}
			return open({ ...seatOptions, sessionManager }, custody);
		},
	};
}
