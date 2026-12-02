// Durable command execution receipts owned by the existing shared host, not task scheduling authority.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SharedPresentationIdentity } from "../../core/shared-session-engine-factory.ts";
import type { RpcCommand } from "./rpc-types.ts";

export type SharedPromptCommand = Extract<RpcCommand, { type: "prompt" }>;
export interface SharedPromptEffect {
	acknowledge(): void;
	settle(leafId: string | null): void;
	uncertain(): void;
}
export interface SharedPromptEffects {
	begin(
		identity: SharedPresentationIdentity,
		command: SharedPromptCommand,
		provider: string,
		model: string,
		leafId: string | null,
	): SharedPromptEffect;
}

/**
 * Use one durable connection supplied by the existing host, separate from the
 * coordinator's task authority. No raw prompt, credentials or task-state writes.
 * The host owns database path, permissions, lifetime and independent reconciliation.
 */
export function createSharedPromptEffects(db: DatabaseSync): SharedPromptEffects {
	// FULL sync is required before dispatch; a commit failure must refuse the prompt.
	db.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000");
	db.exec(
		[
			"CREATE TABLE IF NOT EXISTS shared_prompt_effects_v1 (",
			"session_id TEXT NOT NULL, request_id TEXT NOT NULL, room_id TEXT NOT NULL, pane_id TEXT NOT NULL,",
			"terminal_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,",
			"payload_sha256 TEXT NOT NULL, payload_bytes INTEGER NOT NULL, before_leaf TEXT, after_leaf TEXT,",
			"state TEXT NOT NULL CHECK(state IN ('attempted','preflight_ack','settled_unverified','effect_unknown')),",
			"attempted_at INTEGER NOT NULL, acknowledged_at INTEGER, settled_at INTEGER,",
			"PRIMARY KEY(session_id, request_id)) STRICT;",
			"CREATE INDEX IF NOT EXISTS shared_prompt_effects_pending_v1 ON shared_prompt_effects_v1(session_id,state);",
		].join(" "),
	);
	const reserve = db.prepare(
		[
			"INSERT INTO shared_prompt_effects_v1(session_id,request_id,room_id,pane_id,terminal_id,provider,model,",
			"payload_sha256,payload_bytes,before_leaf,state,attempted_at)",
			"SELECT ?,?,?,?,?,?,?,?,?,?,'attempted',?",
			"WHERE NOT EXISTS(SELECT 1 FROM shared_prompt_effects_v1 WHERE session_id=?",
			"AND state IN ('attempted','preflight_ack','effect_unknown'))",
			"ON CONFLICT(session_id,request_id) DO NOTHING",
		].join(" "),
	);
	const existing = db.prepare("SELECT state FROM shared_prompt_effects_v1 WHERE session_id=? AND request_id=?");
	const ack = db.prepare(
		[
			"UPDATE shared_prompt_effects_v1 SET state='preflight_ack', acknowledged_at=?",
			"WHERE session_id=? AND request_id=? AND state='attempted'",
		].join(" "),
	);
	const settle = db.prepare(
		[
			"UPDATE shared_prompt_effects_v1 SET state='settled_unverified',after_leaf=?,settled_at=?",
			"WHERE session_id=? AND request_id=? AND state='preflight_ack'",
		].join(" "),
	);
	const uncertain = db.prepare(
		[
			"UPDATE shared_prompt_effects_v1 SET state='effect_unknown',settled_at=?",
			"WHERE session_id=? AND request_id=? AND state IN ('attempted','preflight_ack')",
		].join(" "),
	);
	return {
		begin(identity, command, provider, model, leafId) {
			// RPC data crossed the wire; validate the request identity before durable intent.
			const id = command.id;
			if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id))
				throw new Error("Shared prompt requires a stable request ID");
			if (typeof command.message !== "string" || !provider || !model)
				throw new Error("Shared prompt has no verified model or text");
			// Hash the exact parsed command payload once. A reused ID never executes again,
			// even if its payload changed. This is an execution receipt, not a success claim.
			const bytes = JSON.stringify([command.message, command.images ?? null, command.streamingBehavior ?? null]);
			const hash = createHash("sha256").update(bytes).digest("hex");
			const sid = identity.sessionId;
			const result = reserve.run(
				sid,
				id,
				identity.roomId,
				identity.paneId,
				identity.terminalId,
				provider,
				model,
				hash,
				Buffer.byteLength(bytes),
				leafId,
				Date.now(),
				sid,
			);
			if (Number(result.changes) !== 1) {
				if (existing.get(sid, id))
					throw new Error("Shared prompt request already recorded; reconcile without replay");
				throw new Error("Shared prompt has an unresolved earlier effect");
			}
			function requireChange(changes: number | bigint): void {
				if (Number(changes) !== 1) throw new Error("Shared prompt effect transition refused");
			}
			return {
				acknowledge() {
					requireChange(ack.run(Date.now(), sid, id).changes);
				},
				settle(afterLeaf) {
					requireChange(settle.run(afterLeaf, Date.now(), sid, id).changes);
				},
				uncertain() {
					requireChange(uncertain.run(Date.now(), sid, id).changes);
				},
			};
		},
	};
}
