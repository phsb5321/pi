/** Validation and atomic apply of proposals on Pi's 8 harness surfaces, plus ledger rollback. */

import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, posix, resolve, sep } from "node:path";
import {
	appendLedgerEntryUnlocked,
	readLedger,
	restoreSnapshots,
	rollbackLast,
	withLedgerLock,
	writeFileAtomic,
} from "./ledger.ts";
import type { ApplyResult, HarnessComponent, HarnessProposal, LedgerEntry, LedgerFileSnapshot } from "./types.ts";

export const MANAGED_START = "<!-- pi-harness:begin -->";
export const MANAGED_END = "<!-- pi-harness:end -->";
export const MAX_MANAGED_LINES = 40;
export const MAX_MANAGED_CHARS = 3_200;
export const MAX_DELTA_CHARS = 12_000;
export const C8_REJECTION_REASON = "c8_plugin writes executable code; harness-reflect never auto-applies code surfaces";

export interface ApplyOptions {
	allowScripts?: boolean;
}

export interface ValidationResult {
	valid: boolean;
	errors: string[];
}

const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

let entrySeq = 0;

interface PlannedFile {
	relPath: string;
	nextContent: string;
}

/** Escape a relative POSIX path for containment checks under cwd. */
function isInsideCwd(cwd: string, targetRel: string): boolean {
	const root = resolve(cwd);
	const resolved = resolve(root, targetRel);
	return resolved.startsWith(root + sep) && resolved !== root;
}

/** Reject symlinks on existing path components (both inside-out escapes and direct file links). */
function hasSymlinkComponent(cwd: string, absPath: string): boolean {
	const root = resolve(cwd);
	const rel = resolve(absPath).slice(root.length).split(sep).filter(Boolean);
	let current = root;
	for (const segment of rel) {
		current = join(current, segment);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			// not created yet; deeper components cannot exist either
			break;
		}
	}
	return false;
}

/** Ensure nearest existing ancestor resolves to a real path inside cwd. */
function realpathContained(cwd: string, absTarget: string): boolean {
	let current = absTarget;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
	try {
		const realCwd = realpathSync(cwd);
		const realAncestor = realpathSync(current);
		return realAncestor === realCwd || realAncestor.startsWith(realCwd + sep);
	} catch {
		return false;
	}
}

function checkTargetRel(component: HarnessComponent, targetRel: string): string | undefined {
	if (typeof targetRel !== "string" || !targetRel.trim()) return "targetRel must be a non-empty string";
	if (
		targetRel.includes("\\") ||
		targetRel.startsWith("/") ||
		targetRel.startsWith("~") ||
		/^[A-Za-z]:/.test(targetRel)
	) {
		return `targetRel must be a relative POSIX path (got "${targetRel}")`;
	}
	const segments = targetRel.split("/");
	if (segments.some((s) => !s || s === "." || s === ".." || DISALLOWED_CONTROL_RE.test(s))) {
		return `targetRel contains invalid or traversal segments: "${targetRel}"`;
	}
	if (posix.normalize(targetRel) !== targetRel) return `targetRel is not normalized: "${targetRel}"`;

	switch (component) {
		case "c1_prompt":
			return targetRel === "AGENTS.md" ? undefined : 'c1_prompt targetRel must be exactly "AGENTS.md"';
		case "c2_rules": {
			if (targetRel === "RULES.md") return undefined;
			const m = /^\.pi\/rules\/([a-z0-9-]+)\.md$/.exec(targetRel);
			return m && KEBAB_RE.test(m[1]!)
				? undefined
				: "c2_rules targetRel must be RULES.md or .pi/rules/<kebab-slug>.md";
		}
		case "c3_memory": {
			const m = /^\.pi\/agent\/memory\/([a-z0-9-]+)\.md$/.exec(targetRel);
			return m && KEBAB_RE.test(m[1]!) ? undefined : "c3_memory targetRel must be .pi/agent/memory/<kebab-slug>.md";
		}
		case "c4_tool_guidance":
			return targetRel === ".pi/rules/tool-guidance.md"
				? undefined
				: 'c4_tool_guidance targetRel must be ".pi/rules/tool-guidance.md"';
		case "c5_subagent": {
			const m = /^\.pi\/agents\/([a-z0-9-]+)\.md$/.exec(targetRel);
			return m && KEBAB_RE.test(m[1]!) ? undefined : "c5_subagent targetRel must be .pi/agents/<kebab-name>.md";
		}
		case "c6_skill": {
			const m = /^\.pi\/skills\/([^/]+)\/SKILL\.md$/.exec(targetRel);
			if (!m || !KEBAB_RE.test(m[1]!)) return "c6_skill targetRel must be .pi/skills/<kebab-name>/SKILL.md";
			return undefined;
		}
		case "c7_script": {
			const m = /^\.pi\/scripts\/([a-z0-9-]+)\.py$/.exec(targetRel);
			return m && KEBAB_RE.test(m[1]!) ? undefined : "c7_script targetRel must be .pi/scripts/<kebab-name>.py";
		}
		case "c8_plugin":
			return targetRel.startsWith(".pi/extensions/")
				? undefined
				: "c8_plugin targetRel must be under .pi/extensions/";
	}
}

function skillNameFromTarget(targetRel: string): string {
	return targetRel.split("/")[2] ?? "";
}

function validateSkill(p: HarnessProposal, targetRel: string): string[] {
	const errors: string[] = [];
	if (typeof p.triggerLine !== "string" || p.triggerLine.trim().length === 0) {
		errors.push("c6_skill requires a non-empty triggerLine telling future runs when to invoke it");
	} else if (/[\r\n]/.test(p.triggerLine) || p.triggerLine.length > 200) {
		errors.push("c6_skill triggerLine must be a single line of at most 200 characters");
	}
	const dirName = skillNameFromTarget(targetRel);
	const nameMatch = /^name:\s*([^\s#]+)\s*$/m.exec(p.contentDelta.slice(0, 800));
	if (nameMatch && nameMatch[1] !== dirName) {
		errors.push(`c6_skill frontmatter name "${nameMatch[1]}" does not match target directory "${dirName}"`);
	}
	return errors;
}

function validateSubagent(p: HarnessProposal): string[] {
	const errors: string[] = [];
	const head = p.contentDelta.slice(0, 1200);
	if (!/^name:\s*\S+/m.test(head)) errors.push("c5_subagent contentDelta must include frontmatter name:");
	if (!/^description:\s*\S+/m.test(head))
		errors.push("c5_subagent contentDelta must include frontmatter description:");
	const toolsMatch = /^tools:\s*(.+)$/m.exec(head);
	if (!toolsMatch) {
		errors.push("c5_subagent contentDelta must include a read-only tools: allowlist");
	} else {
		const tools = toolsMatch[1]!.split(",").map((t) => t.trim().replace(/^['"]|['"]$/g, ""));
		if (tools.some((t) => ["bash", "edit", "write"].includes(t))) {
			errors.push("c5_subagent tools allowlist must not grant bash, edit, or write by default");
		}
	}
	return errors;
}

/** Deterministic validation of target fence, symlinks, markers, sizes, and per-surface policy. */
export function validateProposal(p: HarnessProposal, cwd: string, opts?: ApplyOptions): ValidationResult {
	const errors: string[] = [];
	if (!p || typeof p !== "object") return { valid: false, errors: ["Proposal must be an object"] };
	if (p.component === "c8_plugin") {
		errors.push(C8_REJECTION_REASON);
		return { valid: false, errors };
	}
	if (p.component === "c7_script" && opts?.allowScripts !== true) {
		errors.push("c7_script is proposal-only by default; set allowScripts: true to write script files");
	}
	if (typeof p.id !== "string" || !p.id.trim()) errors.push("Proposal id must be a non-empty string");
	if (typeof p.summary !== "string" || !p.summary.trim()) errors.push("Proposal summary must be a non-empty string");
	if (typeof p.contentDelta !== "string" || !p.contentDelta.trim())
		errors.push("contentDelta must be a non-empty string");
	if (typeof p.confidence !== "number" || !Number.isFinite(p.confidence))
		errors.push("confidence must be a finite number");

	const pathError = checkTargetRel(p.component, p.targetRel);
	if (pathError) {
		errors.push(pathError);
	} else if (typeof cwd === "string" && cwd) {
		const absTarget = resolve(cwd, p.targetRel);
		if (!isInsideCwd(cwd, p.targetRel)) {
			errors.push(`targetRel escapes project root: ${p.targetRel}`);
		} else {
			if (hasSymlinkComponent(cwd, absTarget)) {
				errors.push(`Security violation: target path traverses a symlink (${p.targetRel})`);
			}
			if (!realpathContained(cwd, absTarget)) {
				errors.push(`Security violation: target path resolves outside project root via symlink (${p.targetRel})`);
			}
		}
	}

	if (typeof p.contentDelta === "string") {
		if (p.contentDelta.length > MAX_DELTA_CHARS) errors.push(`contentDelta exceeds ${MAX_DELTA_CHARS} characters`);
		if (DISALLOWED_CONTROL_RE.test(p.contentDelta))
			errors.push("contentDelta contains disallowed control characters");
		if (p.contentDelta.includes(MANAGED_START) || p.contentDelta.includes(MANAGED_END)) {
			errors.push("contentDelta must not contain pi-harness managed-section markers");
		}
	}

	if (p.component === "c6_skill" && !pathError) errors.push(...validateSkill(p, p.targetRel));
	if (p.component === "c5_subagent") errors.push(...validateSubagent(p));
	if ((p.component === "c2_rules" || p.component === "c3_memory") && typeof p.contentDelta === "string") {
		const maxLines = p.component === "c2_rules" ? 60 : 80;
		if (p.contentDelta.trimEnd().split("\n").length > maxLines) {
			errors.push(`${p.component} contentDelta exceeds ${maxLines}-line cap`);
		}
	}
	if (p.component === "c1_prompt" && errors.length === 0) {
		const preview = previewManagedAppend(cwd, "AGENTS.md", [p.contentDelta]);
		if (preview.error) errors.push(preview.error);
	}
	if (p.component === "c4_tool_guidance" && errors.length === 0) {
		const preview = previewManagedAppend(cwd, ".pi/rules/tool-guidance.md", [p.contentDelta]);
		if (preview.error) errors.push(preview.error);
	}
	if (p.component === "c6_skill" && p.triggerLine && errors.length === 0) {
		// Pre-flight managed AGENTS.md capacity so a skill is never orphaned without its trigger.
		const check = previewManagedAppend(cwd, "AGENTS.md", [p.triggerLine.trim()]);
		if (check.error) errors.push(check.error);
	}
	return { valid: errors.length === 0, errors };
}

interface ManagedParts {
	before: string;
	lines: string[];
	after: string;
}

function parseManaged(existing: string): ManagedParts | null {
	const start = existing.indexOf(MANAGED_START);
	const end = existing.indexOf(MANAGED_END);
	if (start === -1 && end === -1) return null;
	if (start === -1 || end === -1 || end < start) throw new Error("Malformed pi-harness managed markers in file");
	return {
		before: existing.slice(0, start),
		lines: existing
			.slice(start + MANAGED_START.length, end)
			.split("\n")
			.map((l) => l.trimEnd())
			.filter((l) => l.trim().length > 0),
		after: existing.slice(end + MANAGED_END.length),
	};
}

function renderManaged(parts: ManagedParts): string {
	const inner = parts.lines.join("\n");
	const innerChars = inner.length;
	if (parts.lines.length > MAX_MANAGED_LINES || innerChars > MAX_MANAGED_CHARS) {
		throw new Error(
			`Managed section cap exceeded (max ${MAX_MANAGED_LINES} lines / ${MAX_MANAGED_CHARS} chars; got ${parts.lines.length} lines, ${innerChars} chars)`,
		);
	}
	const block = parts.lines.length ? `${MANAGED_START}\n${inner}\n${MANAGED_END}` : `${MANAGED_START}\n${MANAGED_END}`;
	const head = parts.before.length ? `${parts.before.replace(/\s+$/, "")}\n\n` : "";
	const tail = parts.after.trim().length ? `\n\n${parts.after.replace(/^\s+/, "")}` : "";
	return `${head}${block}\n${tail}`;
}

function mergeManagedLines(existing: string, additions: string[]): string {
	const parts = parseManaged(existing);
	const base: ManagedParts = parts ?? { before: existing, lines: [], after: "" };
	const seen = new Set(base.lines.map((l) => l.trim()));
	const merged = [...base.lines];
	for (const raw of additions) {
		for (const line of raw.split("\n")) {
			const trimmed = line.trimEnd();
			if (!trimmed.trim() || seen.has(trimmed.trim())) continue;
			seen.add(trimmed.trim());
			merged.push(trimmed);
		}
	}
	return renderManaged({ ...base, lines: merged });
}

function previewManagedAppend(cwd: string, relPath: string, additions: string[]): { next?: string; error?: string } {
	try {
		const abs = join(resolve(cwd), relPath);
		const existing = existsSync(abs) ? readFileSync(abs, "utf-8") : "";
		return { next: mergeManagedLines(existing, additions) };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

function stripFrontmatter(text: string): string {
	if (!text.startsWith("---\n")) return text.trim();
	const end = text.indexOf("\n---", 4);
	if (end === -1) return text.trim();
	return text
		.slice(end + 4)
		.replace(/^\n+/, "")
		.trimEnd();
}

function buildSkillFile(p: HarnessProposal): string {
	const name = skillNameFromTarget(p.targetRel);
	const rawDesc = (p.triggerLine || p.summary)
		.replace(/^-\s*When\s+/i, "")
		.replace(/\s+/g, " ")
		.trim();
	const description = (rawDesc || p.summary).slice(0, 160);
	const body = stripFrontmatter(p.contentDelta);
	return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

function planProposalFiles(p: HarnessProposal, cwd: string): PlannedFile[] {
	const readExisting = (rel: string): string => {
		const abs = join(resolve(cwd), rel);
		return existsSync(abs) ? readFileSync(abs, "utf-8") : "";
	};
	switch (p.component) {
		case "c1_prompt":
			return [{ relPath: "AGENTS.md", nextContent: mergeManagedLines(readExisting("AGENTS.md"), [p.contentDelta]) }];
		case "c4_tool_guidance": {
			const rel = ".pi/rules/tool-guidance.md";
			return [{ relPath: rel, nextContent: mergeManagedLines(readExisting(rel), [p.contentDelta]) }];
		}
		case "c6_skill": {
			const plans: PlannedFile[] = [{ relPath: p.targetRel, nextContent: buildSkillFile(p) }];
			if (p.triggerLine) {
				plans.push({
					relPath: "AGENTS.md",
					nextContent: mergeManagedLines(readExisting("AGENTS.md"), [p.triggerLine.trim()]),
				});
			}
			return plans;
		}
		default:
			return [{ relPath: p.targetRel, nextContent: `${p.contentDelta.trimEnd()}\n` }];
	}
}

/**
 * Apply one validated proposal atomically under the ledger lock.
 * Stores previous content of every touched file so rollback restores both byte-for-byte.
 */
export function applyProposal(p: HarnessProposal, cwd: string, opts?: ApplyOptions): ApplyResult {
	const root = resolve(cwd);
	return withLedgerLock(root, () => {
		const validation = validateProposal(p, root, opts);
		if (!validation.valid) return { success: false, error: validation.errors.join("; ") };
		let plans: PlannedFile[];
		try {
			plans = planProposalFiles(p, root);
		} catch (err) {
			return { success: false, error: err instanceof Error ? err.message : String(err) };
		}
		const previousFiles: LedgerFileSnapshot[] = [];
		const changed: PlannedFile[] = [];
		for (const plan of plans) {
			const abs = join(root, plan.relPath);
			const existed = existsSync(abs);
			const prior = existed ? readFileSync(abs, "utf-8") : undefined;
			previousFiles.push({ relPath: plan.relPath, existed, content: prior });
			if (!existed || prior !== plan.nextContent) changed.push(plan);
		}
		if (changed.length === 0) return { success: true, unchanged: true, previousFiles };

		try {
			for (const plan of changed) writeFileAtomic(join(root, plan.relPath), plan.nextContent);
			const entry: LedgerEntry = {
				id: `h2-${Date.now()}-${++entrySeq}-${Math.random().toString(36).slice(2, 7)}`,
				cwd: root,
				timestamp: Date.now(),
				component: p.component,
				targetRel: p.targetRel,
				summary: p.summary,
				action: previousFiles.some((f) => !f.existed) ? "CREATE" : "UPDATE",
				previousFiles,
				status: "APPLIED",
				appliedContent: p.contentDelta,
				confidence: p.confidence,
			};
			appendLedgerEntryUnlocked(root, entry);
			return { success: true, ledgerEntry: entry, previousFiles };
		} catch (err) {
			// Best-effort rollback of partial writes so files never diverge from ledger state.
			for (const snap of [...previousFiles].reverse()) {
				const abs = join(root, snap.relPath);
				try {
					if (snap.existed && snap.content !== undefined) writeFileAtomic(abs, snap.content);
					else if (!snap.existed) rmSync(abs, { force: true });
				} catch {
					// surface original error below
				}
			}
			return { success: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
}

/**
 * Roll back a specific ledger entry's recorded file snapshots directly.
 * Also marks the matching entry REVERTED in cwd's ledger when it is stored there.
 */
export function revertEntry(entry: LedgerEntry, cwd?: string): ApplyResult {
	const root = resolve(cwd ?? entry.cwd ?? process.cwd());
	return withLedgerLock(root, () => {
		try {
			restoreSnapshots(root, entry.previousFiles);
			const ledger = readLedger(root);
			const stored = ledger.entries.find((e) => e.id === entry.id);
			if (stored && stored.status !== "REVERTED") {
				stored.status = "REVERTED";
				stored.revertedAt = Date.now();
				writeFileAtomic(
					join(root, ".pi/harness/ledger.json"),
					`${JSON.stringify({ version: 1, entries: ledger.entries }, null, 2)}\n`,
				);
			}
			return { success: true, ledgerEntry: stored ? { ...stored } : entry, previousFiles: entry.previousFiles };
		} catch (err) {
			return { success: false, error: err instanceof Error ? err.message : String(err) };
		}
	});
}

export { rollbackLast };
