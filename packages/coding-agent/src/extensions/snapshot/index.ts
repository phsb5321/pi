/**
 * Snapshot extension: per-turn content-addressed file tree snapshots with /revert and /undo-turn.
 * Opt-in: requires --flag snapshot or options.enabled === true.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import { SnapshotCore, type SnapshotCoreOptions } from "./core.ts";
import { SnapshotManager, type SnapshotRecord } from "./manager.ts";

export type { FileDiff } from "./diff-parser.ts";
export { SnapshotCore };
export type { SnapshotCoreOptions };

export function createSnapshotCore(options: SnapshotCoreOptions): SnapshotCore {
	return new SnapshotCore(options);
}

export interface SnapshotExtensionOptions {
	/** Override snapshot storage directory. Default: os.tmpdir()/pi-snapshots. */
	storageDir?: string;
	/** Programmatically enable without --flag snapshot. Default: false. */
	enabled?: boolean;
	/** Skip confirmation dialog on /revert. Default: true (require confirm). */
	requireConfirm?: boolean;
}

async function recordSnapshot(
	core: SnapshotCore,
	mgr: SnapshotManager,
	turnIndex: number,
	messageEntryId: string,
	label: string,
	appendEntry: (customType: string, data?: unknown) => void,
): Promise<void> {
	const treeId = await core.capture();
	if (!treeId) return;
	const record: SnapshotRecord = { turnIndex, messageEntryId, treeId, timestamp: Date.now(), label };
	mgr.add(record);
	appendEntry("snapshot", record);
}

function resolveTarget(
	args: string,
	mgr: SnapshotManager,
): { record: SnapshotRecord; description: string } | undefined {
	const all = mgr.getAll();
	if (all.length === 0) return undefined;
	const trimmed = args
		.trim()
		.replace(/^--yes\s*/, "")
		.trim();
	if (!trimmed || trimmed === "session-start") {
		const r = mgr.findByLabel("session-start");
		if (r) return { record: r, description: "session-start" };
	}
	const num = Number.parseInt(trimmed, 10);
	if (!Number.isNaN(num) && num >= 0) {
		const byTurn = mgr.findByTurnIndex(num);
		if (byTurn) return { record: byTurn, description: `turn ${num}` };
	}
	const byPrefix = mgr.findByTreePrefix(trimmed);
	if (byPrefix) return { record: byPrefix, description: byPrefix.treeId.slice(0, 8) };
	const byLabel = mgr.findByLabel(trimmed);
	if (byLabel) return { record: byLabel, description: trimmed };
	return undefined;
}

async function executeRevert(
	core: SnapshotCore,
	mgr: SnapshotManager,
	args: string,
	ctx: ExtensionContext,
	requireConfirm: boolean,
): Promise<void> {
	const all = mgr.getAll();
	if (all.length === 0) {
		ctx.ui.notify("No snapshots captured yet. Enable with --flag snapshot.", "warning");
		return;
	}

	const hasYes = args.includes("--yes");
	let target = resolveTarget(args, mgr);

	if (!target && ctx.hasUI) {
		const labels = all.map(
			(r, i) => `${i + 1}. [${r.label}] ${r.treeId.slice(0, 8)} @ ${new Date(r.timestamp).toISOString()}`,
		);
		const choice = await ctx.ui.select("Restore files from snapshot", labels);
		if (!choice) return;
		const idx = labels.indexOf(choice);
		if (idx >= 0 && all[idx]) target = { record: all[idx]!, description: all[idx]!.label };
	}

	if (!target) {
		ctx.ui.notify("No matching snapshot found.", "warning");
		return;
	}

	const current = mgr.getLatest();
	if (!current) {
		ctx.ui.notify("Cannot determine current state.", "warning");
		return;
	}

	const changed = await core.files(target.record.treeId, current.treeId);
	if (changed.length === 0) {
		ctx.ui.notify("No file changes to restore.", "info");
		return;
	}

	if (!ctx.hasUI) {
		if (requireConfirm && !hasYes) {
			ctx.ui.notify("Use /revert --yes [id] to confirm in non-interactive mode.", "warning");
			return;
		}
	} else if (requireConfirm && !hasYes) {
		const preview =
			changed.slice(0, 10).join("\n") + (changed.length > 10 ? `\n... and ${changed.length - 10} more` : "");
		const ok = await ctx.ui.confirm(`Restore ${changed.length} file(s) from ${target.description}?`, preview);
		if (!ok) return;
	}

	const fileMap = new Map(changed.map((p) => [p, target!.record.treeId] as [string, string]));
	await core.restore({ files: fileMap });
	ctx.ui.notify(`Restored ${changed.length} file(s) from ${target.description}.`, "info");
}

async function executeUndoTurn(core: SnapshotCore, mgr: SnapshotManager, ctx: ExtensionContext): Promise<void> {
	const all = mgr.getAll();
	const beforeTurn = all.filter((r) => r.label.startsWith("before-turn-")).at(-1);
	if (!beforeTurn) {
		ctx.ui.notify("No before-turn snapshot found.", "warning");
		return;
	}
	const current = mgr.getLatest();
	if (!current) return;
	const changed = await core.files(beforeTurn.treeId, current.treeId);
	if (changed.length === 0) {
		ctx.ui.notify("No file changes since last turn.", "info");
		return;
	}
	const fileMap = new Map(changed.map((p) => [p, beforeTurn.treeId] as [string, string]));
	await core.restore({ files: fileMap });
	ctx.ui.notify(`Undid ${changed.length} file change(s) from last turn.`, "info");
}

export function createSnapshotExtension(options: SnapshotExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		const storageDir = options.storageDir ?? join(tmpdir(), "pi-snapshots");
		const core = new SnapshotCore({ cwd: pi.getCwd(), storageDir, enabled: true });
		const mgr = new SnapshotManager();
		const isEnabled = () => options.enabled === true || pi.getFlag("snapshot") === true;
		const requireConfirm = options.requireConfirm !== false;

		pi.registerFlag("snapshot", {
			description: "Capture per-turn file snapshots and enable /undo-turn",
			type: "boolean",
		});

		pi.on("session_start", async (_event, _ctx) => {
			if (!isEnabled()) return undefined;
			await recordSnapshot(core, mgr, 0, "root", "session-start", (t, d) => {
				pi.appendEntry(t, d);
			});
			return undefined;
		});

		pi.on("turn_start", async (event, _ctx) => {
			if (!isEnabled()) return undefined;
			const label = `before-turn-${event.turnIndex}`;
			await recordSnapshot(core, mgr, event.turnIndex, label, label, (t, d) => {
				pi.appendEntry(t, d);
			});
			return undefined;
		});

		pi.on("turn_end", async (event, _ctx) => {
			if (!isEnabled()) return undefined;
			await recordSnapshot(
				core,
				mgr,
				event.turnIndex,
				event.messageEntryId,
				`after-turn-${event.turnIndex}`,
				(t, d) => {
					pi.appendEntry(t, d);
				},
			);
			return undefined;
		});

		pi.on?.("session_before_unload", () => {
			if (!isEnabled()) return undefined;
			return mgr.size() > 0 ? { cancel: true, reason: "per-turn snapshots are tracked in memory" } : undefined;
		});

		pi.registerCommand("snapshot", {
			description: "Show captured file snapshots",
			handler: async (_args, ctx) => {
				const all = mgr.getAll();
				if (all.length === 0) {
					ctx.ui.notify("No snapshots captured. Enable with --flag snapshot.", "info");
					return;
				}
				const lines = all.map(
					(r, i) => `${i + 1}. [${r.label}] ${r.treeId.slice(0, 8)} @ ${new Date(r.timestamp).toISOString()}`,
				);
				ctx.ui.notify(lines.join("\n"), "info");
			},
		});

		pi.registerCommand("revert", {
			description: "Restore files to a previous snapshot. Usage: /revert [id|index|session-start] [--yes]",
			handler: async (args, ctx) => {
				await executeRevert(core, mgr, args, ctx, requireConfirm);
			},
		});

		pi.registerCommand("undo-turn", {
			description: "Restore files to the state before the last turn",
			handler: async (_args, ctx) => {
				await executeUndoTurn(core, mgr, ctx);
			},
		});
	};
}

export default createSnapshotExtension();
