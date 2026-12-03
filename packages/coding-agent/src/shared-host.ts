import { chmodSync, closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { SharedProviderAuthority } from "./core/model-runtime.ts";
import {
	createSharedSessionEngineFactory,
	type SharedPersistentSeatOptions,
	type SharedPresentationIdentity,
	type SharedSeatEngine,
} from "./core/shared-session-engine-factory.ts";
import type { RpcCommand } from "./modes/rpc/rpc-types.ts";
import { createSharedPromptEffects, type SharedPromptEffects } from "./modes/rpc/shared-prompt-effects.ts";
import type { SharedRpcPresentationOptions } from "./modes/rpc/shared-rpc-presentation.ts";
import {
	createSharedRpcSocketAdmission,
	type SharedRpcSocketConnection,
	type SharedRpcSocketGrant,
} from "./modes/rpc/shared-rpc-socket.ts";
import {
	createSharedWriterTransfer,
	type ReadFrozenNativeDraft,
	type SharedWriterTransferPlan,
} from "./modes/rpc/shared-writer-transfer.ts";

export interface SharedHostSeatOptions
	extends Omit<SharedPersistentSeatOptions, "presentationIdentity">,
		Pick<SharedRpcPresentationOptions, "getTheme" | "reportDiagnostics" | "onShutdownRequested"> {
	readonly identity: SharedPresentationIdentity;
	/** The native owner supplies an explicit denial or a fresh synchronous recheck under its authority. */
	authorizeCommand(command: RpcCommand): (() => void) | undefined | Promise<(() => void) | undefined>;
	/** Recheck native identity/custody before minting each one-use capability. */
	assertGrantAuthority(): void;
	/** Current seat/provider admission at the runtime dispatch boundary. */
	authorizeProviderInvocation: SharedProviderAuthority;
}

export interface SharedHostSeat {
	issueGrant(): SharedRpcSocketGrant;
	/** Capture before reconciliation; the returned operation cannot approve a replacement connection. */
	observeConnection(): { confirmResync(): void };
	close(): Promise<void>;
}

export type SharedHostWriter = {
	readonly plan: SharedWriterTransferPlan;
	readonly epoch: string;
	readonly readFrozenDraft: ReadFrozenNativeDraft;
} & ({ readonly role: "incumbent" } | { readonly role: "successor"; assertEditorResynced(): void });

export interface SharedManagedHostSeat extends SharedHostSeat {
	releaseWriter(): Promise<void>;
}

export interface SharedHost {
	openPersistentSeat(options: SharedHostSeatOptions): Promise<SharedHostSeat>;
	openManagedSeat(options: SharedHostSeatOptions, writer: SharedHostWriter): Promise<SharedManagedHostSeat>;
	close(): Promise<void>;
}

export interface SharedHostOptions {
	/** Pre-provisioned, real, owner-only directory for this service instance. */
	readonly directory: string;
	/** Required for a native managed host; do not fall back to the ordinary open path. */
	readonly managedOnly?: boolean;
	/** Called only inside the trusted launcher. Grant delivery and reconciliation stay with its native owner. */
	bindAuthority(host: SharedHost): Promise<void> | void;
}

/** Compose the existing resident engine, private Unix admission and host-local SQLite journal. */
export async function startSharedHost(options: SharedHostOptions): Promise<SharedHost> {
	const { directory } = options;
	if (process.platform !== "linux" || !isAbsolute(directory) || realpathSync(directory) !== directory)
		throw new Error("Shared host requires a canonical absolute Linux directory");
	const dir = lstatSync(directory);
	if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
		throw new Error("Shared host directory must belong to its user and have mode 0700");
	const socketPath = join(directory, "host.sock");
	if (Buffer.byteLength(socketPath) > 107) throw new Error("Shared host socket path exceeds Linux Unix socket limit");
	const journalPath = join(directory, "prompt-effects.sqlite");
	const admission = createSharedRpcSocketAdmission();
	const factory = createSharedSessionEngineFactory();
	const seats = new Set<SharedHostSeat>();
	const connections = new Set<Socket>();
	const bound = new Map<string, SharedRpcSocketConnection>();
	let db: DatabaseSync | undefined;
	let journal: SharedPromptEffects | undefined;
	let transfer: ReturnType<typeof createSharedWriterTransfer>;
	let managedSession: StatementSync;
	const managedOnly = options.managedOnly === true;
	let ready = false;
	let closing = false;
	let opening = 0;
	let closeAttempt: Promise<void> | undefined;
	const server = createServer((socket) => {
		if (!ready || closing || connections.size >= 1024) {
			socket.destroy();
			return;
		}
		connections.add(socket);
		socket.once("close", () => connections.delete(socket));
		void admission.accept(socket).then(
			(connection) => {
				if (socket.destroyed) return;
				bound.set(connection.sessionId, connection);
				socket.once("close", () => {
					if (bound.get(connection.sessionId) === connection) bound.delete(connection.sessionId);
				});
			},
			() => {
				/* Admission closes a failed physical connection without retrying attachment. */
			},
		);
	});
	async function openSeat(options: SharedHostSeatOptions, writer?: SharedHostWriter): Promise<SharedManagedHostSeat> {
		if (!journal || closing) throw new Error("Shared host is not accepting seats");
		const {
			identity: sourceIdentity,
			authorizeCommand,
			assertGrantAuthority,
			authorizeProviderInvocation,
			getTheme,
			reportDiagnostics,
			onShutdownRequested,
			...seatOptions
		} = options;
		if (typeof authorizeProviderInvocation !== "function")
			throw new Error("Shared host requires provider invocation authority");
		const identity = Object.freeze({ ...sourceIdentity });
		if (identity.sessionId !== seatOptions.expectedSessionId)
			throw new Error("Shared host session identity mismatch");
		assertGrantAuthority();
		const native = writer && { ...writer, plan: { ...writer.plan, identity: { ...writer.plan.identity } } };
		let cutting = false;
		const acceptedSeat = {
			...seatOptions,
			presentationIdentity: identity,
			async createModelRuntime() {
				const runtime = await seatOptions.createModelRuntime();
				runtime.bindSharedInvocationFence(seatOptions.model, (invocation) => {
					assertAvailable();
					return authorizeProviderInvocation(invocation);
				});
				return runtime;
			},
		};
		function assertAvailable() {
			if (closing || cutting) throw new Error("Shared host seat is draining");
			assertGrantAuthority();
			if (native?.role === "successor") native.assertEditorResynced();
		}
		opening++;
		try {
			let engine: SharedSeatEngine;
			if (!native) {
				if (managedOnly) throw new Error("Managed host requires the writer transfer port");
				engine = await factory.openPersistent(acceptedSeat, (manager) => {
					if (managedSession.get(manager.getSessionId()))
						throw new Error("Managed transcript cannot use ordinary reopen");
				});
			} else if (native.role === "incumbent") {
				engine = await transfer.openIncumbent(native.plan, native.epoch, acceptedSeat);
			} else {
				engine = await transfer.acquire(native.plan, native.epoch, acceptedSeat, native.readFrozenDraft);
			}
			const route = admission.register(engine, {
				identity,
				assertGrantAuthority: assertAvailable,
				getTheme,
				reportDiagnostics,
				onShutdownRequested,
				promptEffects: journal,
				async authorizeCommand(command) {
					assertAvailable();
					const recheck = await authorizeCommand(command);
					if (!recheck) throw new Error("Shared host command not admitted");
					return () => {
						assertAvailable();
						recheck();
					};
				},
			});
			const seat: SharedManagedHostSeat = {
				issueGrant() {
					return route.issueGrant();
				},
				observeConnection() {
					const connection = bound.get(identity.sessionId);
					if (!connection || closing) throw new Error("Shared host has no active connection to reconcile");
					return {
						confirmResync() {
							if (bound.get(identity.sessionId) !== connection)
								throw new Error("Shared host connection changed during reconciliation");
							assertAvailable();
							connection.confirmResync();
						},
					};
				},
				async releaseWriter() {
					if (native?.role !== "incumbent") throw new Error("Writer release requires the exact incumbent");
					assertAvailable();
					cutting = true;
					await transfer.release(native.plan, native.epoch, engine, route, native.readFrozenDraft);
					seats.delete(seat);
				},
				async close() {
					await route.close();
					engine.close();
					seats.delete(seat);
				},
			};
			seats.add(seat);
			return seat;
		} finally {
			opening--;
		}
	}
	const host: SharedHost = {
		openPersistentSeat(options) {
			return openSeat(options);
		},
		openManagedSeat(options, writer) {
			if (!managedOnly) return Promise.reject(new Error("Writer transfer requires managed host mode"));
			return openSeat(options, writer);
		},
		close() {
			if (closeAttempt) return closeAttempt;
			closing = true;
			closeAttempt = (async () => {
				if (opening) throw new Error("Shared host has an in-flight seat open");
				for (const seat of seats) await seat.close();
				for (const socket of connections) socket.destroy();
				await new Promise<void>((resolve, reject) => {
					server.close((error) => (error ? reject(error) : resolve()));
				});
				db?.close();
			})().catch((error: unknown) => {
				closeAttempt = undefined;
				throw error;
			});
			return closeAttempt;
		},
	};

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	try {
		// Node owns pathname cleanup. Never remove a stale or occupied socket on startup failure.
		chmodSync(socketPath, 0o600);
		try {
			closeSync(openSync(journalPath, "wx", 0o600));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const file = lstatSync(journalPath);
		if (!file.isFile() || file.nlink !== 1 || file.uid !== dir.uid || (file.mode & 0o777) !== 0o600)
			throw new Error("Shared host journal must be an owner-only regular file");
		db = new DatabaseSync(journalPath);
		journal = createSharedPromptEffects(db);
		transfer = createSharedWriterTransfer(db, factory);
		managedSession = db.prepare("SELECT 1 FROM shared_writer_transfer_v1 WHERE session_id=?");
		await options.bindAuthority(host);
		ready = true;
		return host;
	} catch (error) {
		await host.close();
		throw error;
	}
}

// The explicit owner preload imports the same entry module. No socket client can configure the host.
let authority: SharedHostOptions | undefined;
export function configureSharedHost(options: SharedHostOptions): void {
	if (authority) throw new Error("Shared host authority already configured");
	authority = options;
}

export async function runSharedHost(): Promise<void> {
	if (!authority) throw new Error("Shared host requires an explicit authenticated owner preload");
	const host = await startSharedHost(authority);
	const stop = () => {
		void host.close().then(
			() => {
				process.off("SIGTERM", stop);
				process.off("SIGINT", stop);
			},
			() => {
				console.error("Shared host drain refused; reconcile open seats before retrying shutdown");
			},
		);
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}
