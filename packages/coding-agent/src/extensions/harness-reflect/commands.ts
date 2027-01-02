/** Pure status/review/apply/rollback command helpers for /harness-reflect. */

import type { ExtensionCommandContext } from "../../core/extensions/types.ts";
import { listLedgerEntries, rollbackLast } from "./ledger.ts";
import { listLessons, renderRelevantLessons } from "./lessons.ts";
import { applyProposal, validateProposal } from "./surface.ts";
import type { FrictionPoint, HarnessProposal, LedgerEntry } from "./types.ts";

export interface DiagnosticsReport {
	toolStats: { calls: number; errors: number };
	friction: FrictionPoint[];
	proposals: HarnessProposal[];
}

export function formatDiagnosticsSummary(report: DiagnosticsReport, pendingCount: number, cwd: string): string {
	const lines = [
		`Harness² reflection (${cwd})`,
		`Tool calls: ${report.toolStats.calls} (${report.toolStats.errors} errors). Friction points: ${report.friction.length}.`,
	];
	for (const f of report.friction.slice(0, 4)) {
		lines.push(`- [${f.type}${f.toolName ? `:${f.toolName}` : ""}] ${f.description}`);
	}
	lines.push(`Pending proposals: ${pendingCount} (use /harness-reflect review, then /harness-reflect apply <id>).`);
	return lines.join("\n");
}

export function formatReviewLines(proposals: readonly HarnessProposal[], cwd: string, allowScripts: boolean): string {
	if (proposals.length === 0) return "No pending harness-reflect proposals. Run /harness-reflect first.";
	const lines = ["Pending proposals:"];
	for (const p of proposals) {
		const v = validateProposal(p, cwd, { allowScripts });
		const mark = v.valid ? "VALID" : `INVALID (${v.errors.join("; ")})`;
		lines.push(`- ${p.id} [${p.component}] ${p.summary} -> ${p.targetRel} [${mark}]`);
	}
	return lines.join("\n");
}

export function formatStatusReport(
	cwd: string,
	branchEntries: number,
	report: DiagnosticsReport | undefined,
	pending: readonly HarnessProposal[],
): string {
	const ledger = listLedgerEntries(cwd);
	const applied = ledger.filter((e: LedgerEntry) => e.status === "APPLIED");
	const skills = applied.filter((e) => e.component === "c6_skill").length;
	const rules = applied.filter(
		(e) => e.component === "c2_rules" || e.component === "c1_prompt" || e.component === "c4_tool_guidance",
	).length;
	return [
		`Harness² status: entries=${branchEntries}, ledger active=${applied.length} (skills=${skills}, rules=${rules}), lessons=${listLessons(cwd).length}, pending proposals=${pending.length}`,
		report
			? `Last diagnosis: tool calls=${report.toolStats.calls}, errors=${report.toolStats.errors}, friction=${report.friction.length}`
			: "No diagnosis run yet this session.",
	].join("\n");
}

export interface CommandDeps {
	cwd: string;
	getBranch: () => Array<{ type: string }>;
	pending: HarnessProposal[];
	allowScripts: boolean;
	diagnose: () => Promise<DiagnosticsReport> | DiagnosticsReport;
}

export async function runReflectCommand(
	args: string,
	ctx: ExtensionCommandContext,
	deps: CommandDeps,
): Promise<string> {
	const trimmed = args.trim();
	const [sub = "", rest = ""] = trimmed.split(/\s+(.+)/s).map((s) => s ?? "") as [string, string?];
	let summary: string;
	if (sub === "status") {
		const branch = deps.getBranch();
		summary = formatStatusReport(deps.cwd, branch.length, undefined, deps.pending);
	} else if (sub === "review") {
		summary = formatReviewLines(deps.pending, deps.cwd, deps.allowScripts);
	} else if (sub === "lessons") {
		const lessons = listLessons(deps.cwd);
		summary = lessons.length
			? `Experience library (${lessons.length}):\n${lessons.map((l) => `- [${l.cue}] ${l.lesson}`).join("\n")}`
			: renderRelevantLessons(deps.cwd, "", 500) || "Experience library is empty.";
	} else if (sub === "apply") {
		const id = rest.trim();
		const p = deps.pending.find((item) => item.id === id);
		if (!p) summary = `Proposal "${id}" not found in pending proposals. Run /harness-reflect review.`;
		else {
			const res = applyProposal(p, deps.cwd, { allowScripts: deps.allowScripts });
			if (res.success) {
				summary = res.unchanged
					? `Proposal ${p.id} already applied (unchanged).`
					: `Applied ${p.id} (${p.component}); rollback id: ${res.ledgerEntry?.id ?? ""}`;
				if (res.ledgerEntry) deps.pending.splice(deps.pending.indexOf(p), 1);
			} else {
				summary = `Apply failed for ${p.id}: ${res.error}`;
			}
		}
	} else if (sub === "rollback") {
		const res = rollbackLast(deps.cwd, rest.trim() || undefined);
		summary = res.success
			? `Rolled back ledger entry ${res.ledgerEntry?.id} (${res.ledgerEntry?.summary ?? ""}).`
			: `Rollback failed: ${res.error}`;
	} else {
		const report = await deps.diagnose();
		deps.pending.splice(0, deps.pending.length, ...report.proposals);
		summary = formatDiagnosticsSummary(report, report.proposals.length, deps.cwd);
	}
	ctx.ui.notify(summary, "info");
	return summary;
}
