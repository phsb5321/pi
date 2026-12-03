// One cooperative native writer handover through the existing shared host's journal and engine adapter.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SessionManager } from "../../core/session-manager.ts";
import type { WriterTranscriptCheckpoint } from "../../core/session-writer-custody.ts";
import type {
	createSharedSessionEngineFactory,
	SharedPersistentSeatOptions,
	SharedPresentationIdentity,
	SharedSeatEngine,
} from "../../core/shared-session-engine-factory.ts";
import type { SharedRpcSocketSeat } from "./shared-rpc-socket.ts";

export interface SharedWriterTransferPlan {
	readonly id: string;
	readonly incumbent: string;
	readonly successor: string;
	readonly identity: SharedPresentationIdentity;
}

/** Host-provided native editor checkpoint. The editor must stay frozen until owner resync. */
export type ReadFrozenNativeDraft = () => Uint8Array;

/**
 * Host-only, single-hop P08. Use the same host-owned durable DB as shared prompt effects,
 * never the task authority DB. The existing entrypoint authenticates owner epochs, native
 * identity and draft provenance, and must route ALL opens for the managed session here.
 * A process exit never advances a phase or authorizes an ordinary persistent reopen.
 */
export function createSharedWriterTransfer(
	db: DatabaseSync,
	factory: ReturnType<typeof createSharedSessionEngineFactory>,
) {
	const main = db
		.prepare("PRAGMA database_list")
		.all()
		.find((row) => row.name === "main");
	const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
	if (!main?.file || mode === "off" || mode === "memory")
		throw new Error("Writer transfer requires the durable shared host journal");
	db.exec(`
		PRAGMA synchronous=FULL;
		PRAGMA busy_timeout=1000;
		CREATE TABLE IF NOT EXISTS shared_writer_transfer_v1 (
			session_id TEXT PRIMARY KEY NOT NULL,
			plan TEXT NOT NULL,
			phase TEXT NOT NULL CHECK(phase IN ('incumbent','releasing','released','acquiring','acquired')),
			checkpoint TEXT,
			leaf_id TEXT
		) STRICT;
	`);
	const insert = db.prepare(
		"INSERT INTO shared_writer_transfer_v1 (session_id,plan,phase) VALUES (?, ?, 'incumbent') ON CONFLICT(session_id) DO NOTHING",
	);
	const lookup = db.prepare(
		"SELECT plan, phase, checkpoint, leaf_id FROM shared_writer_transfer_v1 WHERE session_id=?",
	);
	const update = db.prepare(
		"UPDATE shared_writer_transfer_v1 SET phase=?, checkpoint=?, leaf_id=? WHERE session_id=? AND plan=? AND phase=?",
	);
	// The host initializes the existing prompt journal before installing this port.
	const unsettled = db.prepare(
		"SELECT 1 FROM shared_prompt_effects_v1 WHERE session_id=? AND state IN ('attempted','preflight_ack','effect_unknown') LIMIT 1",
	);
	const incumbents = new WeakMap<SharedSeatEngine, string>();

	function requireAutocommit(): void {
		if (db.isTransaction) throw new Error("Writer transfer requires an autocommit journal connection");
	}

	function transition(
		key: string,
		sessionId: string,
		from: string,
		to: string,
		checkpoint: string | null,
		leaf: string | null = null,
	): void {
		requireAutocommit();
		if (Number(update.run(to, checkpoint, leaf, sessionId, key, from).changes) !== 1)
			throw new Error("Writer transfer phase refused; reconcile without replay");
	}

	function requireSettled(sessionId: string): void {
		if (unsettled.get(sessionId)) throw new Error("Writer transfer requires prompt-effect reconciliation");
	}

	return {
		async openIncumbent(plan: SharedWriterTransferPlan, caller: string, options: SharedPersistentSeatOptions) {
			const key = planKey(plan);
			const sid = plan.identity.sessionId;
			if (caller !== plan.incumbent) throw new Error("Writer transfer incumbent refused");
			assertRoute(plan, options);
			const engine = await factory.openPersistent(options, () => {
				requireAutocommit();
				if (Number(insert.run(sid, key).changes) !== 1)
					throw new Error("Writer transfer incumbent already recorded; reconcile without replay");
			});
			incumbents.set(engine, key);
			return engine;
		},

		async release(
			plan: SharedWriterTransferPlan,
			caller: string,
			engine: SharedSeatEngine,
			route: SharedRpcSocketSeat,
			readDraft: ReadFrozenNativeDraft,
		): Promise<void> {
			const key = planKey(plan);
			const sid = plan.identity.sessionId;
			if (caller !== plan.incumbent || incumbents.get(engine) !== key)
				throw new Error("Writer transfer stale incumbent refused");
			requireSettled(sid);
			transition(key, sid, "incumbent", "releasing", null);
			// Physical EOF is not this operation. Only close the logical route when quiescent.
			await route.close();
			requireSettled(sid);
			const { session } = engine;
			const model = session.model;
			if (!model) throw new Error("Writer transfer requires exact model and effort");
			const leaf = session.sessionManager.getLeafId();
			const checkpoint = seal(
				engine.writerCheckpoint(),
				leaf,
				model.provider,
				model.id,
				session.thinkingLevel,
				readDraft,
			);
			requireAutocommit();
			// Existing close calls fdatasync on accepted appends before relinquishing the lock.
			engine.close();
			incumbents.delete(engine);
			transition(key, sid, "releasing", "released", checkpoint, leaf);
		},

		async acquire(
			plan: SharedWriterTransferPlan,
			caller: string,
			options: SharedPersistentSeatOptions,
			readDraft: ReadFrozenNativeDraft,
		): Promise<SharedSeatEngine> {
			const key = planKey(plan);
			const sid = plan.identity.sessionId;
			if (caller !== plan.successor) throw new Error("Writer transfer successor refused");
			assertRoute(plan, options);
			let accepted: string | undefined;
			let engine: SharedSeatEngine | undefined;
			try {
				engine = await factory.openPersistent(options, (manager, checkpoint) => {
					const row = lookup.get(sid);
					if (row?.plan !== key || row.phase !== "released")
						throw new Error("Writer transfer release not available; reconcile without replay");
					requireSettled(sid);
					if (typeof row.leaf_id !== "string") throw new Error("Writer transfer requires a persisted branch leaf");
					manager.branch(row.leaf_id);
					const observed = seal(
						checkpoint(),
						manager.getLeafId(),
						options.model.provider,
						options.model.id,
						options.thinkingLevel,
						readDraft,
					);
					if (row.checkpoint !== observed) throw new Error("Writer transfer checkpoint mismatch");
					// SDK would append metadata if the chosen branch had no messages or effort record.
					if (manager.getCwd() !== options.cwd) throw new Error("Writer transfer cwd mismatch");
					assertReadOnlyResume(manager);
					transition(key, sid, "released", "acquiring", observed, manager.getLeafId());
					accepted = observed;
				});
				const model = engine.session.model;
				const opened = seal(
					engine.writerCheckpoint(),
					engine.session.sessionManager.getLeafId(),
					model?.provider,
					model?.id,
					engine.session.thinkingLevel,
					readDraft,
				);
				if (opened !== accepted) throw new Error("Writer transfer checkpoint changed during acquisition");
				requireSettled(sid);
				transition(key, sid, "acquiring", "acquired", opened, engine.session.sessionManager.getLeafId());
				return engine;
			} catch (error) {
				engine?.close();
				throw error;
			}
		},
	};
}

function assertReadOnlyResume(manager: SessionManager): void {
	if (
		manager.buildSessionContext().messages.length === 0 ||
		!manager.getBranch().some((entry) => entry.type === "thinking_level_change")
	)
		throw new Error("Writer transfer would change transcript during resume");
}

function identityKey(identity: SharedPresentationIdentity): string[] {
	return [identity.roomId, identity.paneId, identity.terminalId, identity.sessionId];
}

function planKey(plan: SharedWriterTransferPlan): string {
	const identity = identityKey(plan.identity);
	if (!plan.id || !plan.incumbent || !plan.successor || plan.incumbent === plan.successor || identity.some((v) => !v))
		throw new Error("Invalid native writer transfer plan");
	return JSON.stringify([plan.id, plan.incumbent, plan.successor, ...identity]);
}

function assertRoute(plan: SharedWriterTransferPlan, options: SharedPersistentSeatOptions): void {
	if (
		options.expectedSessionId !== plan.identity.sessionId ||
		!options.presentationIdentity ||
		JSON.stringify(identityKey(options.presentationIdentity)) !== JSON.stringify(identityKey(plan.identity))
	)
		throw new Error("Writer transfer native route mismatch");
}

function seal(
	transcript: WriterTranscriptCheckpoint,
	leaf: string | null,
	provider: string | undefined,
	model: string | undefined,
	effort: string,
	readDraft: ReadFrozenNativeDraft,
): string {
	const draft = readDraft();
	return JSON.stringify([
		transcript.path,
		transcript.device,
		transcript.inode,
		transcript.bytes,
		transcript.sha256,
		leaf,
		provider,
		model,
		effort,
		draft.byteLength,
		createHash("sha256").update(draft).digest("hex"),
	]);
}
