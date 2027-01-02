/**
 * Path-safe personal workspace primitives ported from OpenCode's HomeMemoryPlugin.
 *
 * The workspace holds four named subtrees (`memory/`, `docs/`, `scripts/`, `skills/`).
 * Nothing in it is read into the model context automatically; agents read files on demand
 * through the `memory_*` tools and skills are contributed to Pi's skill loader by path.
 */

import { type Dirent, existsSync, lstatSync, realpathSync, type Stats } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const MESSAGE_LIMIT = 4_000;
export const MESSAGE_HEAD_LIMIT = 1_500;
export const MESSAGE_TAIL_LIMIT = 2_500;

export const WORKSPACE_SUBDIRS = ["memory", "docs", "scripts", "skills"] as const;
export type WorkspaceSubdir = (typeof WORKSPACE_SUBDIRS)[number];
export type WorkspaceEntryKind = "memory" | "doc" | "script" | "skill";

export interface WorkspaceIndexEntry {
	relPath: string;
	size: number;
	mtimeMs: number;
	kind: WorkspaceEntryKind;
	skippedSymlink?: boolean;
}

export interface WorkspaceIndex {
	entries: WorkspaceIndexEntry[];
	totalBytes: number;
	truncated: boolean;
}

export interface WorkspaceSkill {
	name: string;
	description: string;
	filePath: string;
}

const SENSITIVE_FILENAMES = new Set([".env", "credentials", "id_rsa", "id_ed25519", "auth.json"]);
const BLOCKED_DIR_NAMES = new Set([".git", ".aws", ".ssh"]);
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const README_TEXT = [
	"# Personal memory",
	"",
	"What the agent has learned about you across projects: preferences, people, accounts (non-secret), decisions and corrections.",
	"Notes for one project only go in `projects/<project-name>/`. Rules every contributor should follow belong in that project's AGENTS.md.",
	"Secrets (passwords, API keys, tokens, private keys) never belong here; note only where they are configured.",
	"",
].join("\n");

/** Default personal workspace location: `~/.pi/personal-workspace`. */
export function defaultWorkspaceDir(_cwd?: string): string {
	return path.join(homedir(), ".pi", "personal-workspace");
}

/** Normalize a workspace-relative path, rejecting traversal, absolute paths and NUL bytes. */
export function normalizeRel(relPath: string): string {
	if (relPath.includes("\0")) throw new Error("Invalid path: NUL byte is not allowed");
	const slashed = relPath.replaceAll("\\", "/");
	if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed) || slashed.startsWith("~")) {
		throw new Error(`Path must be relative to the workspace: ${relPath}`);
	}
	const rawSegments = slashed.split("/");
	if (rawSegments.some((segment) => segment === "..")) {
		throw new Error(`Path traversal ("..") is not allowed: ${relPath}`);
	}
	const segments = rawSegments.filter((segment) => segment !== "" && segment !== ".");
	return segments.join("/");
}

/**
 * Resolve `relPath` strictly inside `rootDir`, confined to the four workspace subdirectories,
 * with no sensitive filenames, `.git` or symlink escapes (verified against realpath on disk).
 */
export function resolveInsideWorkspace(rootDir: string, relPath: string): string {
	const rel = normalizeRel(relPath);
	const segments = rel === "" ? [] : rel.split("/");
	if (segments.length === 0 || !WORKSPACE_SUBDIRS.includes(segments[0] as WorkspaceSubdir)) {
		throw new Error(`Path must be inside one of ${WORKSPACE_SUBDIRS.join(", ")}: ${relPath}`);
	}
	for (const segment of segments) {
		if (BLOCKED_DIR_NAMES.has(segment.toLowerCase())) {
			throw new Error(`Reserved directory name is not allowed: ${segment}`);
		}
	}
	const leaf = segments[segments.length - 1] ?? "";
	if (SENSITIVE_FILENAMES.has(leaf.toLowerCase())) {
		throw new Error(`Sensitive filename is not allowed in workspace: ${leaf}`);
	}

	const rootAbs = path.resolve(rootDir);
	const abs = path.resolve(rootAbs, rel);
	if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
		throw new Error(`Path escapes workspace root: ${relPath}`);
	}

	// Resolve every existing ancestor's realpath so symlinks pointing outside root (even dangling
	// links whose target directory exists elsewhere) cannot redirect a later write.
	const realRoot = realpathNearestExisting(rootAbs);
	let prefix = rootAbs;
	for (const segment of segments) {
		prefix = path.join(prefix, segment);
		let stats: ReturnType<typeof lstatSync> | undefined;
		try {
			stats = lstatSync(prefix);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (!stats) continue;
		if (stats.isSymbolicLink()) {
			throwIfDanglingSymlink(prefix);
		}
		const realPrefix = realpathSync(prefix);
		if (realPrefix !== realRoot && !realPrefix.startsWith(realRoot + path.sep)) {
			throw new Error(`Symlink escapes workspace root: ${relPath}`);
		}
	}
	return abs;
}

/** Head/tail clip with an explicit omission marker, scaled to fit `maxChars`, never splitting surrogates. */
export function headTailClip(
	text: string,
	maxChars: number = MESSAGE_LIMIT,
	headChars: number = MESSAGE_HEAD_LIMIT,
	tailChars: number = MESSAGE_TAIL_LIMIT,
): string {
	const limit = Math.max(0, Math.floor(maxChars));
	if (text.length <= limit) return text;

	if (limit < 40) return `${text.slice(0, Math.max(0, limit - 1))}${limit > 0 ? "…" : ""}`;

	const totalWeight = Math.max(1, headChars + tailChars);
	let marker = "\n[... 0 chars omitted ...]\n";
	for (let pass = 0; pass < 6; pass++) {
		const bodyBudget = Math.max(0, limit - marker.length);
		const hBudget = Math.floor((bodyBudget * headChars) / totalWeight);
		const tBudget = bodyBudget - hBudget;
		const omitted = text.length - hBudget - tBudget;
		const nextMarker = `\n[... ${omitted} chars omitted ...]\n`;
		if (nextMarker === marker || pass === 5) {
			let headEnd = Math.min(hBudget, text.length);
			const tailStartCandidate = Math.max(headEnd, text.length - tBudget);
			let tailStart = tailStartCandidate;
			if (splitsSurrogate(text, headEnd)) headEnd--;
			if (tailStart > headEnd && splitsSurrogate(text, tailStart)) tailStart--;
			const exactOmitted = text.length - headEnd - (text.length - tailStart);
			const finalMarker = `\n[... ${exactOmitted} chars omitted ...]\n`;
			if (headEnd + finalMarker.length + (text.length - tailStart) > limit) {
				return `${text.slice(0, limit - 1)}…`;
			}
			return `${text.slice(0, headEnd)}${finalMarker}${text.slice(tailStart)}`;
		}
		marker = nextMarker;
	}
	return text;
}

/** Project folder name under `memory/projects/`: basename sanitized to `[A-Za-z0-9._-]`, max 64 chars. */
export function projectMemoryKey(cwd: string): string {
	const base = path.basename(path.resolve(cwd));
	const cleaned = base
		.replace(/\s+/g, "-")
		.replace(/[^A-Za-z0-9._-]/g, "-")
		.replace(/^\.+/, "")
		.replace(/\.+$/, "")
		.slice(0, 64);
	return cleaned.length > 0 ? cleaned : "project";
}

/** System-prompt section describing the workspace; contains paths and rules only, never file contents. */
export function buildWorkspaceDescription(workspaceDir: string): string {
	const memory = path.join(workspaceDir, "memory");
	const docs = path.join(workspaceDir, "docs");
	const scripts = path.join(workspaceDir, "scripts");
	const skills = path.join(workspaceDir, "skills");
	return [
		`Your personal workspace for helping this user across all projects and sessions is ${workspaceDir}. It persists between conversations and nothing in it is loaded automatically, so look here before asking the user something they may have told you before, and before redoing work.`,
		`- ${memory}: what you know about the user and want to remember: preferences, people, accounts, decisions, corrections they gave you (non-secret). Notes that only apply to one project go in \`memory/projects/<name>\` (${path.join(memory, "projects", "<name>")}), a folder named after the project. Rules every contributor should follow belong in the project's own AGENTS.md instead.`,
		`- ${docs}: documents you write or manage for the user.`,
		`- ${scripts}: reusable scripts you build for recurring tasks, stored as text on disk and never auto-executed by the extension.`,
		`- ${skills}: skills you write for the user's recurring workflows, one per ${path.join(skills, "<name>", "SKILL.md")} in the standard SKILL.md format. They are discoverable as skills across sessions and load on demand.`,
		`Use the memory_list, memory_read, memory_write and memory_forget tools to manage files (paths relative to ${workspaceDir}). Keep files small and well named so grep finds them. Don't use it for throwaway scratch work. Never store passwords, API keys, tokens or private keys in memory; note only where they are configured.`,
	].join("\n");
}

/** Create the four workspace subdirectories (mode 0o700) plus `memory/projects`, seeding README once. */
export async function initWorkspace(rootDir: string): Promise<void> {
	const targets = [
		rootDir,
		...WORKSPACE_SUBDIRS.map((sub) => path.join(rootDir, sub)),
		path.join(rootDir, "memory", "projects"),
	];
	await mkdir(rootDir, { recursive: true, mode: 0o700 });
	for (const target of targets) {
		await mkdir(target, { recursive: true, mode: 0o700 });
	}
	for (const sub of [...WORKSPACE_SUBDIRS, path.join("memory", "projects")]) {
		// Only directories inside the workspace root, never rootDir itself (a user-supplied parent may have its own mode).
		await chmod(path.join(rootDir, sub), 0o700);
	}
	const readmePath = path.join(rootDir, "memory", "README.md");
	try {
		await writeFile(readmePath, README_TEXT, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** Deterministic bounded inventory of the workspace; never follows symlinks. */
export async function indexWorkspace(
	rootDir: string,
	opts: { maxEntries?: number; maxBytes?: number } = {},
): Promise<WorkspaceIndex> {
	const maxEntries = opts.maxEntries ?? 500;
	const maxBytes = opts.maxBytes ?? 20 * 1024 * 1024;
	const entries: WorkspaceIndexEntry[] = [];
	let totalBytes = 0;
	let truncated = false;

	const roots: Array<{ subdir: WorkspaceSubdir; kind: WorkspaceEntryKind }> = [
		{ subdir: "memory", kind: "memory" },
		{ subdir: "docs", kind: "doc" },
		{ subdir: "scripts", kind: "script" },
		{ subdir: "skills", kind: "skill" },
	];

	const walk = async (dirAbs: string, kind: WorkspaceEntryKind): Promise<void> => {
		if (truncated) return;
		let items: Dirent[];
		try {
			items = await readdir(dirAbs, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const item of items) {
			if (entries.length >= maxEntries || totalBytes > maxBytes) {
				truncated = true;
				return;
			}
			const abs = path.join(dirAbs, item.name);
			const relPath = path.relative(path.resolve(rootDir), abs).split(path.sep).join("/");
			const st = await lstatOrUndefined(abs);
			if (!st) continue;
			if (st.isSymbolicLink()) {
				entries.push({ relPath, size: 0, mtimeMs: st.mtimeMs, kind, skippedSymlink: true });
				continue;
			}
			if (st.isDirectory()) {
				await walk(abs, kind);
				continue;
			}
			if (!st.isFile()) continue;
			if (totalBytes + st.size > maxBytes) {
				truncated = true;
				return;
			}
			totalBytes += st.size;
			entries.push({ relPath, size: st.size, mtimeMs: st.mtimeMs, kind });
		}
	};

	for (const { subdir, kind } of roots) {
		if (truncated) break;
		await walk(path.join(path.resolve(rootDir), subdir), kind);
	}
	entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
	return { entries, totalBytes, truncated };
}

/** Read one workspace file with containment checks and head/tail clipping. */
export async function readWorkspaceFile(
	rootDir: string,
	relPath: string,
	maxChars: number = MESSAGE_LIMIT,
): Promise<{ relPath: string; content: string; truncated: boolean; size: number }> {
	const abs = resolveInsideWorkspace(rootDir, relPath);
	const st = await lstatOrUndefined(abs);
	if (!st) throw new Error(`File not found in workspace: ${relPath}`);
	if (st.isSymbolicLink()) throw new Error(`Refusing to read symlink: ${relPath}`);
	if (st.isDirectory()) throw new Error(`Path is a directory, not a file: ${relPath}`);
	const raw = await readFile(abs, "utf8");
	const truncated = raw.length > maxChars;
	return {
		relPath: normalizeRel(relPath),
		content: headTailClip(raw, maxChars),
		truncated,
		size: Buffer.byteLength(raw, "utf8"),
	};
}

/** Discover valid `<name>/SKILL.md` skills directly under `skills/` (kebab-case name, description, max 50). */
export async function collectWorkspaceSkills(rootDir: string): Promise<WorkspaceSkill[]> {
	const skillsDir = path.join(path.resolve(rootDir), "skills");
	let items: Dirent[];
	try {
		items = await readdir(skillsDir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const found: WorkspaceSkill[] = [];
	for (const item of items) {
		if (!item.isDirectory() || item.isSymbolicLink()) continue;
		const filePath = path.join(skillsDir, item.name, "SKILL.md");
		try {
			const st = await lstatOrUndefined(filePath);
			if (!st || !st.isFile() || st.size > 256 * 1024) continue;
			const text = await readFile(filePath, "utf8");
			const meta = parseFrontmatter(text);
			if (!meta.name || !SKILL_NAME_PATTERN.test(meta.name) || !meta.description) continue;
			found.push({ name: meta.name, description: meta.description, filePath });
		} catch {}
	}
	found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return found.slice(0, 50);
}

function parseFrontmatter(text: string): { name?: string; description?: string } {
	const normalized = text.replaceAll("\r\n", "\n");
	if (!normalized.startsWith("---\n")) return {};
	const end = normalized.indexOf("\n---", 4);
	if (end === -1) return {};
	const lines = normalized.slice(4, end).split("\n");
	const result: { name?: string; description?: string } = {};
	for (const line of lines) {
		const match = /^(name|description):\s*(.*)$/.exec(line);
		if (!match) continue;
		const value = unquote(match[2].trim());
		if (match[1] === "name") result.name = value;
		else result.description = value;
	}
	return result;
}

function unquote(value: string): string {
	if (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
	) {
		return value.slice(1, -1).trim();
	}
	return value;
}

function splitsSurrogate(text: string, index: number): boolean {
	if (index <= 0 || index >= text.length) return false;
	const before = text.charCodeAt(index - 1);
	const after = text.charCodeAt(index);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function throwIfDanglingSymlink(prefix: string): void {
	try {
		realpathSync(prefix);
	} catch (error) {
		throw new Error(`Cannot resolve symlink in workspace path (${prefix}): ${(error as Error).message}`);
	}
}

function realpathNearestExisting(target: string): string {
	let current = path.resolve(target);
	while (!existsSync(current)) {
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return realpathSync(current);
}

async function lstatOrUndefined(abs: string): Promise<Stats | undefined> {
	try {
		return lstatSync(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
