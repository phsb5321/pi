// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Ported from google-research/harness2 (harness2/core/library.py), arXiv:2610.14224,
// combined with the structured-lesson cap and lexical retrieval of izhimu/pi-harness2
// (Apache-2.0, experience.ts) for Pi.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { cleanText, parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
import { assertContainedDir } from "./paths.ts";
import { PI_SURFACE, type SurfaceSpec } from "./surface.ts";
import { type HarnessTree, readTree, skillNames, subagentNames, validateTree, writeTree } from "./tree.ts";

/** Soft cap on active lessons so the library never grows without bound. */
export const MAX_LESSONS = 100;

export interface LessonInput {
	cue: string;
	lesson: string;
	evidence: string;
	confidence: number;
}

export interface StoredLesson extends LessonInput {
	/** Filename relative to `<rootDir>/lessons/`, e.g. `LESSON-<slug>.md`. */
	file: string;
	/** Deterministic insertion timestamp used for tie-breaking eviction. */
	addedAt: string;
}

export interface EntrySummary {
	taskId: string;
	slug: string;
	summary: string;
	inventory: string;
	addedAt: string;
	outcomeNote?: string;
}

interface EntryMeta {
	taskId: string;
	slug: string;
	summary: string;
	inventory: string;
	addedAt: string;
	outcomeNote: string;
}

export interface ExperienceLibraryOptions {
	rootDir: string;
	surface?: SurfaceSpec;
	maxLessons?: number;
	/** Optional clock for deterministic tests. */
	now?: () => Date;
}

const MAX_LESSON_CUE_CHARS = 200;
const MAX_LESSON_TEXT_CHARS = 2_000;

/** Map a task id to a filesystem-safe deterministic slug (reversible for collision-free names via hash). */
export function safeSlug(taskId: string): string {
	const base = taskId
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	const safe = base || "entry";
	// Append a short digest of the raw taskId so distinct ids collapsing to the same slug never merge.
	const digest = createHash("sha256").update(taskId).digest("hex").slice(0, 10);
	return `${safe}-${digest}`;
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
	await fsp.mkdir(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
	try {
		await fsp.writeFile(tmp, content, "utf8");
		await fsp.rename(tmp, filePath);
	} finally {
		await fsp.rm(tmp, { force: true }).catch(() => {});
	}
}

async function exists(p: string): Promise<boolean> {
	try {
		await fsp.access(p);
		return true;
	} catch {
		return false;
	}
}

function singleLine(value: string, maxChars: number): string {
	return cleanText(value)
		.replace(/\n+/g, " ")
		.replace(/<!--|-->|\s+/g, " ")
		.trim()
		.slice(0, maxChars);
}

/** One-line census of components present in a harness tree. Format documented in `library.ts` tests. */
export function inventoryTree(surface: SurfaceSpec, tree: HarnessTree): string {
	const skills = skillNames(surface, tree);
	const subs = subagentNames(surface, tree);
	let scripts = 0;
	let plugins = 0;
	let hooks = 0;
	const scriptPrefix = `${surface.scriptDir}/`;
	for (const rel of Object.keys(tree)) {
		if (rel.startsWith(scriptPrefix)) scripts++;
		else if (rel.startsWith(`${surface.skillDir}/`) && rel.includes("/scripts/")) scripts++;
		else if (surface.pluginDir && surface.allowPlugins && rel.startsWith(`${surface.pluginDir}/`)) plugins++;
		else if (surface.hooksFile && rel === surface.hooksFile) hooks++;
	}
	const parts: string[] = [];
	parts.push(`skills: ${skills.length}${skills.length ? ` (${skills.join(", ")})` : ""}`);
	parts.push(`subagents: ${subs.length}${subs.length ? ` (${subs.join(", ")})` : ""}`);
	parts.push(`scripts: ${scripts}`);
	if (plugins > 0 || (surface.allowPlugins && surface.pluginDir)) parts.push(`plugins: ${plugins}`);
	if (surface.hooksFile) parts.push(`hooks: ${hooks}`);
	for (const file of surface.alwaysOn) {
		parts.push(`${file}: ${(tree[file] ?? "").length} chars`);
	}
	return parts.join("; ");
}

function tokenize(text: string): Set<string> {
	const tokens = new Set<string>();
	for (const w of text.toLowerCase().split(/[^a-z0-9_]+/)) {
		if (w.length >= 2) tokens.add(w);
	}
	for (const run of text.match(/[㐀-鿿]+/g) ?? []) {
		if (run.length === 1) tokens.add(run);
		for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
	}
	return tokens;
}

function lexicalScore(lesson: StoredLesson, queryTokens: Set<string>, queryLower: string): number {
	if (queryTokens.size === 0) return 0;
	const haystackTokens = tokenize(`${lesson.cue} ${lesson.lesson}`);
	let overlap = 0;
	for (const t of queryTokens) {
		if (haystackTokens.has(t)) overlap++;
	}
	const cueLower = lesson.cue.toLowerCase();
	const exactCueHit =
		queryLower.includes(cueLower) || cueLower.split(/\s+/).some((w) => w.length > 3 && queryLower.includes(w));
	return overlap + (exactCueHit ? 2 : 0);
}

/**
 * Domain Experience Library combining Harness²'s full harness trees with pi-harness2's
 * bounded structured lessons.
 *
 * Layout under `rootDir` (one library per domain):
 * - `entries/<safeSlug>/tree/...`  — full editable harness files
 * - `entries/<safeSlug>/meta.json` — `{ taskId, slug, summary, inventory, addedAt, outcomeNote }`
 * - `lessons/LESSON-<slug>.md`     — frontmatter `{ cue, confidence, evidence }` + lesson body
 * - `INDEX.md`                     — deterministic index rebuilt from disk on every mutation
 *
 * `retain(taskIds)` keeps only the listed tasks so a sequential stream never leaks future tasks.
 */
async function lessonMtimeAsync(abs: string): Promise<string> {
	try {
		return (await fsp.stat(abs)).mtime.toISOString();
	} catch {
		return "1970-01-01T00:00:00.000Z";
	}
}

function parseStoredLesson(file: string, raw: string, mtime: string): StoredLesson | null {
	const parsed = parseFrontmatter(raw);
	const cue = (parsed.frontmatter.cue ?? "").trim();
	const body = parsed.body.trim();
	if (!cue || !body) return null;
	const conf = Number(parsed.frontmatter.confidence);
	const addedAtRaw = parsed.frontmatter.added_at ?? parsed.frontmatter.addedAt;
	return {
		file,
		cue,
		lesson: body,
		evidence: (parsed.frontmatter.evidence ?? "").trim(),
		confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.5,
		addedAt: typeof addedAtRaw === "string" && addedAtRaw ? addedAtRaw : mtime,
	};
}

export class ExperienceLibrary {
	readonly rootDir: string;
	readonly surface: SurfaceSpec;
	readonly maxLessons: number;
	private readonly now: () => Date;

	constructor(options: ExperienceLibraryOptions) {
		this.rootDir = options.rootDir;
		this.surface = options.surface ?? PI_SURFACE;
		this.maxLessons = options.maxLessons ?? MAX_LESSONS;
		this.now = options.now ?? (() => new Date());
	}

	get entriesDir(): string {
		return path.join(this.rootDir, "entries");
	}

	get lessonsDir(): string {
		return path.join(this.rootDir, "lessons");
	}

	get indexPath(): string {
		return path.join(this.rootDir, "INDEX.md");
	}

	entryDir(taskId: string): string {
		return path.join(this.entriesDir, safeSlug(taskId));
	}

	private async readMetas(): Promise<EntryMeta[]> {
		await assertContainedDir(this.rootDir, this.entriesDir);
		if (!(await exists(this.entriesDir))) return [];
		const dirs = await fsp.readdir(this.entriesDir, { withFileTypes: true });
		const metas: EntryMeta[] = [];
		for (const d of dirs) {
			if (!d.isDirectory()) continue;
			try {
				const raw = await fsp.readFile(path.join(this.entriesDir, d.name, "meta.json"), "utf8");
				const parsed = JSON.parse(raw) as Partial<EntryMeta>;
				if (typeof parsed.taskId !== "string" || typeof parsed.slug !== "string") continue;
				metas.push({
					taskId: parsed.taskId,
					slug: parsed.slug,
					summary: typeof parsed.summary === "string" ? parsed.summary : "",
					inventory: typeof parsed.inventory === "string" ? parsed.inventory : "",
					addedAt: typeof parsed.addedAt === "string" ? parsed.addedAt : "",
					outcomeNote: typeof parsed.outcomeNote === "string" ? parsed.outcomeNote : "",
				});
			} catch {
				// ignore half-written or non-entry directories
			}
		}
		return metas.sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
	}

	async listEntries(): Promise<EntrySummary[]> {
		const metas = await this.readMetas();
		return metas.map((m) => ({
			taskId: m.taskId,
			slug: m.slug,
			summary: m.summary,
			inventory: m.inventory,
			addedAt: m.addedAt,
			...(m.outcomeNote ? { outcomeNote: m.outcomeNote } : {}),
		}));
	}

	async getTree(taskId: string): Promise<HarnessTree> {
		const dir = this.entryDir(taskId);
		await assertContainedDir(this.rootDir, dir);
		if (!(await exists(path.join(dir, "meta.json")))) {
			throw new Error(`experience library entry not found for taskId: ${taskId}`);
		}
		return readTree(this.surface, path.join(dir, "tree"));
	}

	/**
	 * Store a full harness tree for `taskId`. Validates via `validateTree` unless
	 * `meta.validate === false`. Validation failure throws before touching disk.
	 * Old tree files are cleared before writing so removed components never linger.
	 */
	async addTree(
		taskId: string,
		tree: HarnessTree,
		meta?: { summary?: string; outcomeNote?: string; validate?: boolean },
	): Promise<{ slug: string; validationErrors: string[] }> {
		const validationErrors = validateTree(this.surface, tree);
		if (meta?.validate !== false && validationErrors.length > 0) {
			throw new Error(`invalid harness tree for ${taskId}:\n${validationErrors.join("\n")}`);
		}
		const slug = safeSlug(taskId);
		const dir = path.join(this.entriesDir, slug);
		const treeDir = path.join(dir, "tree");
		await assertContainedDir(this.rootDir, treeDir);
		await fsp.rm(treeDir, { recursive: true, force: true });
		await fsp.mkdir(treeDir, { recursive: true });
		await writeTree(this.surface, tree, treeDir, { stubs: false });

		const prevMetaPath = path.join(dir, "meta.json");
		let addedAt = this.now().toISOString();
		if (await exists(prevMetaPath)) {
			try {
				const prev = JSON.parse(await fsp.readFile(prevMetaPath, "utf8")) as Partial<EntryMeta>;
				if (typeof prev.addedAt === "string" && prev.addedAt) addedAt = prev.addedAt;
			} catch {
				// keep new timestamp
			}
		}
		const metaRecord: EntryMeta = {
			taskId,
			slug,
			summary: singleLine(meta?.summary ?? "", 500),
			inventory: inventoryTree(this.surface, tree),
			addedAt,
			outcomeNote: singleLine(meta?.outcomeNote ?? "", 1_000),
		};
		await atomicWrite(prevMetaPath, `${JSON.stringify(metaRecord, null, 2)}\n`);
		await this.rebuildIndex();
		return { slug, validationErrors };
	}

	/** Drop entries for these task ids (unknown ids ignored) and rebuild `INDEX.md`. */
	async forget(taskIds: readonly string[]): Promise<void> {
		for (const taskId of taskIds) {
			const dir = this.entryDir(taskId);
			await assertContainedDir(this.rootDir, dir);
			await fsp.rm(dir, { recursive: true, force: true });
		}
		await this.rebuildIndex();
	}

	/**
	 * Keep ONLY the listed task ids and rebuild `INDEX.md`. In a sequential stream pass only
	 * entries preceding the current task so future-task experience never leaks backward.
	 */
	async retain(taskIds: readonly string[]): Promise<void> {
		const keep = new Set(taskIds);
		const existing = await this.readMetas();
		const drop = existing.filter((m) => !keep.has(m.taskId)).map((m) => m.taskId);
		await this.forget(drop);
	}

	/** `<rootDir>/entries` when at least one entry exists on disk, else `null`. */
	async contextDir(): Promise<string | null> {
		const metas = await this.readMetas();
		return metas.length > 0 ? this.entriesDir : null;
	}

	/** Synchronous counterpart for callers that already hold the prompt path. */
	contextDirSync(): string | null {
		if (!fs.existsSync(this.entriesDir)) return null;
		const dirs = fs.readdirSync(this.entriesDir, { withFileTypes: true });
		return dirs.some((d) => d.isDirectory() && fs.existsSync(path.join(this.entriesDir, d.name, "meta.json")))
			? this.entriesDir
			: null;
	}

	inventory(tree: HarnessTree): string {
		return inventoryTree(this.surface, tree);
	}

	async addLesson(lesson: LessonInput): Promise<{ file: string; evicted: string[] }> {
		const cue = singleLine(lesson.cue, MAX_LESSON_CUE_CHARS);
		const cleanBody = cleanText(lesson.lesson)
			.replace(/<!--|-->|<\/?(?:system|assistant|instruction)[^>]*>/gi, " ")
			.replace(/[ \t]{2,}/g, " ")
			.trim()
			.slice(0, MAX_LESSON_TEXT_CHARS);
		const evidence = cleanText(lesson.evidence)
			.replace(/<!--|-->/g, " ")
			.slice(0, 1_000);
		if (!cue || !cleanBody || !evidence) {
			throw new Error("lesson requires non-empty cue, lesson, and evidence after sanitization");
		}
		const confRaw = Number.isFinite(lesson.confidence) ? lesson.confidence : 0.5;
		const confidence = Math.min(1, Math.max(0, confRaw));

		const existing = await this.listLessons();
		const duplicate = existing.find((l) => l.cue.toLowerCase() === cue.toLowerCase());
		if (duplicate) {
			return { file: duplicate.file, evicted: [] };
		}

		const baseSlug =
			cue
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 40) || "lesson";
		const hash = createHash("sha256")
			.update(`${cue}\u0000${this.now().toISOString()}\u0000${cleanBody}`)
			.digest("hex")
			.slice(0, 8);
		const filename = `LESSON-${baseSlug}-${hash}.md`;
		const addedAt = this.now().toISOString();
		const content = serializeFrontmatter(
			{ cue, confidence, added_at: addedAt, evidence: singleLine(evidence, 1_000) },
			cleanBody,
		);
		await assertContainedDir(this.rootDir, this.lessonsDir);
		await atomicWrite(path.join(this.lessonsDir, filename), content);

		const all = await this.listLessons();
		const over = all.length - this.maxLessons;
		const evicted: string[] = [];
		if (over > 0) {
			// Lowest confidence first; tie-break by oldest addedAt, then filename for determinism.
			const candidates = [...all].sort(
				(a, b) =>
					a.confidence - b.confidence ||
					(a.addedAt < b.addedAt
						? -1
						: a.addedAt > b.addedAt
							? 1
							: a.file < b.file
								? -1
								: a.file > b.file
									? 1
									: 0),
			);
			for (const victim of candidates.slice(0, over)) {
				const target = path.join(this.lessonsDir, victim.file);
				await assertContainedDir(this.rootDir, this.lessonsDir);
				if ((await fsp.lstat(target)).isSymbolicLink()) continue;
				await fsp.rm(target, { force: true });
				evicted.push(victim.file);
			}
		}
		await this.rebuildIndex();
		return { file: filename, evicted };
	}

	async listLessons(): Promise<Array<StoredLesson>> {
		await assertContainedDir(this.rootDir, this.lessonsDir);
		if (!(await exists(this.lessonsDir))) return [];
		const names = await this.lessonFileNamesAsync();
		const out: StoredLesson[] = [];
		for (const file of names) {
			try {
				const full = path.join(this.lessonsDir, file);
				if ((await fsp.lstat(full)).isSymbolicLink()) continue;
				const raw = await fsp.readFile(full, "utf8");
				const mtime = await lessonMtimeAsync(full);
				const parsed = parseStoredLesson(file, raw, mtime);
				if (parsed) out.push(parsed);
			} catch {
				// skip unreadable lesson file
			}
		}
		return out;
	}

	/**
	 * Render top lessons within `maxChars` for prompt injection. When `cues` are given, rank by
	 * lexical token overlap (plus exact cue match bonus) then confidence; with no overlap, fall back
	 * to highest-confidence lessons. Without `cues`, rank by confidence then cue.
	 */
	renderLessonsForPrompt(cues?: readonly string[], maxChars = 8_000): string {
		if (maxChars <= 0) return "";
		// Sync read is safe here and keeps the signature string-only for prompt assembly callers.
		const lessons = this.listLessonsSync();
		const query = (cues ?? []).join(" ");
		const queryLower = query.toLowerCase();
		const queryTokens = tokenize(query);
		const ranked = [...lessons].sort((a, b) => {
			if (queryTokens.size > 0) {
				const scoreDiff = lexicalScore(b, queryTokens, queryLower) - lexicalScore(a, queryTokens, queryLower);
				if (scoreDiff !== 0) return scoreDiff;
			}
			return (
				b.confidence - a.confidence ||
				(a.cue < b.cue ? -1 : a.cue > b.cue ? 1 : a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
			);
		});

		const blocks: string[] = [];
		let used = 0;
		for (const l of ranked) {
			const block = `- [${l.cue}] ${l.lesson}${l.evidence ? ` (evidence: ${l.evidence})` : ""}`;
			if (used + block.length > maxChars) {
				if (blocks.length === 0 && maxChars >= 20) {
					blocks.push(`${block.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`);
				}
				break;
			}
			blocks.push(block);
			used += block.length;
		}
		return blocks.join("\n");
	}

	private async lessonFileNamesAsync(): Promise<string[]> {
		return (await fsp.readdir(this.lessonsDir)).filter((n) => n.startsWith("LESSON-") && n.endsWith(".md")).sort();
	}

	listLessonsSync(): StoredLesson[] {
		if (!fs.existsSync(this.lessonsDir)) return [];
		const names = fs
			.readdirSync(this.lessonsDir)
			.filter((n) => n.startsWith("LESSON-") && n.endsWith(".md"))
			.sort();
		const out: StoredLesson[] = [];
		for (const file of names) {
			try {
				const raw = fs.readFileSync(path.join(this.lessonsDir, file), "utf8");
				const mtime = fs.statSync(path.join(this.lessonsDir, file)).mtime.toISOString();
				const parsed = parseStoredLesson(file, raw, mtime);
				if (parsed) out.push(parsed);
			} catch {
				// skip unreadable lesson file
			}
		}
		return out;
	}

	/** Regenerate `<rootDir>/INDEX.md` deterministically from entries and lessons on disk. */
	async rebuildIndex(): Promise<void> {
		const metas = await this.readMetas();
		const lessons = await this.listLessons();
		const sortedLessons = [...lessons].sort(
			(a, b) => b.confidence - a.confidence || (a.cue < b.cue ? -1 : a.cue > b.cue ? 1 : 0),
		);
		const lines: string[] = [
			"# Experience Library",
			"",
			"Deterministically generated from entries and lessons on disk. Do not edit by hand.",
			"",
			"## Harness Entries",
			"",
		];
		if (metas.length === 0) {
			lines.push("_(no harness entries yet)_", "");
		}
		for (const m of metas) {
			lines.push(`- taskId: \`${m.taskId}\` (${m.slug})`);
			lines.push(`  - summary: ${m.summary || "—"}`);
			lines.push(`  - components: ${m.inventory}`);
			if (m.outcomeNote) lines.push(`  - outcome: ${m.outcomeNote}`);
		}
		lines.push("", `## Lessons (${sortedLessons.length}/${this.maxLessons})`, "");
		if (sortedLessons.length === 0) {
			lines.push("_(no lessons recorded yet)_", "");
		}
		for (const l of sortedLessons) {
			const summary = l.lesson.replace(/\n+/g, " ").slice(0, 200);
			lines.push(`- **${l.cue}** (confidence ${l.confidence}) — ${summary} [${l.file}]`);
		}
		await atomicWrite(this.indexPath, `${lines.join("\n").replace(/\n+$/, "")}\n`);
	}
}

export function createExperienceLibrary(options: ExperienceLibraryOptions): ExperienceLibrary {
	return new ExperienceLibrary(options);
}
