// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Ported from google-research/harness2 (harness2/core/tree.py), arXiv:2610.14224.
// Substrate-independent harness tree (relPath -> content) with Pi-native surface rules.

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { parseFrontmatter } from "./frontmatter.ts";
import { KEBAB_NAME_RE, type SurfaceSpec } from "./surface.ts";

/** An editable harness tree mapping normalized relative paths to exact file contents. */
export type HarnessTree = Record<string, string>;

const IGNORED_DIRS = new Set(["__pycache__", ".git"]);
const KEBAB_RE_SOURCE = "[a-z0-9][a-z0-9-]*";

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface SurfacePatterns {
	skill: RegExp;
	skillDir: RegExp;
	skillScript: RegExp;
	subagent: RegExp;
	script: RegExp;
	plugin: RegExp | null;
}

function patterns(surface: SurfaceSpec): SurfacePatterns {
	const sd = escapeRegExp(surface.skillDir);
	const sub = escapeRegExp(surface.subagentDir);
	const scr = escapeRegExp(surface.scriptDir);
	const plugin =
		surface.allowPlugins && surface.pluginDir
			? new RegExp(`^${escapeRegExp(surface.pluginDir)}/(${KEBAB_RE_SOURCE})/index\\.ts$`)
			: null;
	return {
		skill: new RegExp(`^${sd}/(${KEBAB_RE_SOURCE})/SKILL\\.md$`),
		skillDir: new RegExp(`^${sd}/([^/]+)`),
		skillScript: new RegExp(`^${sd}/${KEBAB_RE_SOURCE}/scripts/([A-Za-z0-9_-][A-Za-z0-9._-]*)$`),
		subagent: new RegExp(`^${sub}/(${KEBAB_RE_SOURCE})\\.md$`),
		script: new RegExp(`^${scr}/[A-Za-z0-9._-]+\\.[a-z0-9]+$`),
		plugin,
	};
}

/**
 * Normalize a relative path, rejecting absolute paths, empty results, and any `..` segment.
 * Backslashes are converted to forward slashes before splitting so `..\\secret` is rejected too.
 */
export function normalizeRel(rel: string): string {
	const replaced = rel.trim().replace(/\\/g, "/");
	if (replaced.includes("\u0000")) {
		throw new Error(`path contains NUL byte: ${JSON.stringify(rel)}`);
	}
	if (replaced.startsWith("/")) {
		throw new Error(`path escapes the harness (absolute path): ${JSON.stringify(rel)}`);
	}
	const parts: string[] = [];
	for (const seg of replaced.split("/")) {
		if (seg === "..") {
			throw new Error(`path escapes the harness ('..' segment): ${JSON.stringify(rel)}`);
		}
		if (seg !== "" && seg !== ".") parts.push(seg);
	}
	if (parts.length === 0) {
		throw new Error(`empty harness path: ${JSON.stringify(rel)}`);
	}
	return parts.join("/");
}

/** Predicate: whether `rel` belongs to the editable surface. Never throws. */
export function isAllowed(surface: SurfaceSpec, rel: string): boolean {
	let norm: string;
	try {
		norm = normalizeRel(rel);
	} catch {
		return false;
	}
	if (surface.alwaysOn.includes(norm)) return true;
	if (surface.hooksFile !== null && norm === surface.hooksFile) return true;
	const rx = patterns(surface);
	if (rx.skill.test(norm) || rx.skillScript.test(norm) || rx.subagent.test(norm) || rx.script.test(norm)) {
		return true;
	}
	return rx.plugin ? rx.plugin.test(norm) : false;
}

/** Sorted unique capture-group-1 names matched by `rx` over tree paths. */
function sortedMatchNames(rx: RegExp, tree: HarnessTree): string[] {
	const names = new Set<string>();
	for (const rel of Object.keys(tree)) {
		const m = rx.exec(rel);
		if (m) names.add(m[1]);
	}
	return [...names].sort();
}

/** Sorted names of skills (directories containing SKILL.md) present on the surface in `tree`. */
export function skillNames(surface: SurfaceSpec, tree: HarnessTree): string[] {
	return sortedMatchNames(patterns(surface).skill, tree);
}

/** Sorted names of subagents present in `tree`. */
export function subagentNames(surface: SurfaceSpec, tree: HarnessTree): string[] {
	return sortedMatchNames(patterns(surface).subagent, tree);
}

function sortedKeys(tree: HarnessTree): HarnessTree {
	const out: HarnessTree = {};
	for (const k of Object.keys(tree).sort()) out[k] = tree[k];
	return out;
}

function childRels(entries: fs.Dirent[], relPrefix: string): Array<{ rel: string; name: string; dir: boolean }> {
	const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const out: Array<{ rel: string; name: string; dir: boolean }> = [];
	for (const entry of sorted) {
		if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
		const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		out.push({ rel, name: entry.name, dir: entry.isDirectory() });
	}
	return out;
}

async function walkFiles(current: string, relPrefix: string, out: string[]): Promise<void> {
	let entries: fs.Dirent[];
	try {
		entries = await fsp.readdir(current, { withFileTypes: true });
	} catch {
		return;
	}
	for (const { rel, name, dir } of childRels(entries, relPrefix)) {
		const full = path.join(current, name);
		if (dir) await walkFiles(full, rel, out);
		else out.push(rel);
	}
}

function walkFilesSync(current: string, relPrefix: string, out: string[]): void {
	const stack: Array<{ dir: string; prefix: string }> = [{ dir: current, prefix: relPrefix }];
	while (stack.length > 0) {
		const top = stack.pop();
		if (!top) break;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(top.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const item of childRels(entries, top.prefix)) {
			const full = path.join(top.dir, item.name);
			if (item.dir) stack.push({ dir: full, prefix: item.rel });
			else out.push(item.rel);
		}
	}
}

function isStubOrHidden(rel: string, stubs: Set<string>): boolean {
	if (stubs.has(rel)) return true;
	const base = rel.slice(rel.lastIndexOf("/") + 1);
	return base === ".gitkeep";
}

function isSkillReadme(surface: SurfaceSpec, rel: string): boolean {
	const m = patterns(surface).skillDir.exec(rel);
	if (!m) return false;
	const afterSkill = rel.slice(`${surface.skillDir}/${m[1]}/`.length);
	return afterSkill === "README.md";
}

function filterSurfaceRels(surface: SurfaceSpec, found: string[], rejected?: string[]): string[] {
	const stubs = new Set(surface.stubs.map(([rel]) => rel));
	const allowed: string[] = [];
	for (const rel of found) {
		if (isStubOrHidden(rel, stubs) || isSkillReadme(surface, rel)) continue;
		if (!isAllowed(surface, rel)) {
			rejected?.push(rel);
			continue;
		}
		allowed.push(rel);
	}
	return allowed;
}

/**
 * Read every file on the surface under `dir` into a sorted tree.
 * README stubs, `.gitkeep`, `__pycache__`, and `.git` are skipped. Off-surface files are collected
 * into `opts.rejected` when given.
 */
export async function readTree(
	surface: SurfaceSpec,
	dir: string,
	opts?: { rejected?: string[] },
): Promise<HarnessTree> {
	const found: string[] = [];
	await walkFiles(dir, "", found);
	const rels = filterSurfaceRels(surface, found, opts?.rejected);
	const out: HarnessTree = {};
	for (const rel of rels) {
		out[rel] = await fsp.readFile(path.join(dir, rel), { encoding: "utf8" });
	}
	return sortedKeys(out);
}

/** Synchronous variant of `readTree`. */
export function readTreeSync(surface: SurfaceSpec, dir: string, opts?: { rejected?: string[] }): HarnessTree {
	if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return {};
	const found: string[] = [];
	walkFilesSync(dir, "", found);
	const rels = filterSurfaceRels(surface, found, opts?.rejected);
	const out: HarnessTree = {};
	for (const rel of rels) {
		out[rel] = fs.readFileSync(path.join(dir, rel), "utf8");
	}
	return sortedKeys(out);
}

async function clearAllowedFiles(surface: SurfaceSpec, dest: string, stubs: Set<string>): Promise<void> {
	const found: string[] = [];
	await walkFiles(dest, "", found);
	for (const rel of found) {
		if (isAllowed(surface, rel) || stubs.has(rel)) {
			await fsp.rm(path.join(dest, rel), { force: true });
		}
	}
}

function clearAllowedFilesSync(surface: SurfaceSpec, dest: string, stubs: Set<string>): void {
	const found: string[] = [];
	walkFilesSync(dest, "", found);
	for (const rel of found) {
		if (isAllowed(surface, rel) || stubs.has(rel)) {
			fs.rmSync(path.join(dest, rel), { force: true });
		}
	}
}

function assertAllKeysAllowed(surface: SurfaceSpec, tree: HarnessTree): void {
	const invalid = Object.keys(tree)
		.filter((rel) => !isAllowed(surface, rel))
		.sort();
	if (invalid.length > 0) {
		throw new Error(`refusing to write tree with off-surface paths: ${invalid.join(", ")}`);
	}
}

/**
 * Materialize `tree` at `dest`.
 * All keys are validated before any disk write. Editable surface files already on disk are removed
 * first so stale components do not linger; files outside the surface are preserved by default
 * (`preserveOutsideSurface: false` removes them too). Missing always-on files are created empty.
 */
export async function writeTree(
	surface: SurfaceSpec,
	tree: HarnessTree,
	dest: string,
	opts?: { stubs?: boolean; preserveOutsideSurface?: boolean },
): Promise<string> {
	assertAllKeysAllowed(surface, tree);
	const stubs = new Set(surface.stubs.map(([rel]) => rel));
	await fsp.mkdir(dest, { recursive: true });
	if (opts?.preserveOutsideSurface === false) {
		for (const entry of await fsp.readdir(dest)) {
			await fsp.rm(path.join(dest, entry), { recursive: true, force: true });
		}
	} else {
		await clearAllowedFiles(surface, dest, stubs);
	}
	for (const rel of Object.keys(tree).sort()) {
		const target = path.join(dest, normalizeRel(rel));
		await fsp.mkdir(path.dirname(target), { recursive: true });
		await fsp.writeFile(target, tree[rel], "utf8");
	}
	for (const always of surface.alwaysOn) {
		const target = path.join(dest, always);
		if (!fs.existsSync(target)) {
			await fsp.mkdir(path.dirname(target), { recursive: true });
			await fsp.writeFile(target, "", "utf8");
		}
	}
	if (opts?.stubs) {
		for (const [rel, body] of surface.stubs) {
			const target = path.join(dest, rel);
			await fsp.mkdir(path.dirname(target), { recursive: true });
			if (!fs.existsSync(target)) await fsp.writeFile(target, body, "utf8");
		}
	}
	return dest;
}

/** Synchronous counterpart of `writeTree`, also validating all keys before touching disk. */
export function writeTreeSync(
	surface: SurfaceSpec,
	tree: HarnessTree,
	dest: string,
	opts?: { stubs?: boolean; preserveOutsideSurface?: boolean },
): string {
	assertAllKeysAllowed(surface, tree);
	const stubs = new Set(surface.stubs.map(([rel]) => rel));
	fs.mkdirSync(dest, { recursive: true });
	if (opts?.preserveOutsideSurface === false) {
		for (const entry of fs.readdirSync(dest)) {
			fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
		}
	} else {
		clearAllowedFilesSync(surface, dest, stubs);
	}
	for (const rel of Object.keys(tree).sort()) {
		const target = path.join(dest, normalizeRel(rel));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, tree[rel], "utf8");
	}
	for (const always of surface.alwaysOn) {
		const target = path.join(dest, always);
		if (!fs.existsSync(target)) {
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, "", "utf8");
		}
	}
	if (opts?.stubs) {
		for (const [rel, body] of surface.stubs) {
			const target = path.join(dest, rel);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			if (!fs.existsSync(target)) fs.writeFileSync(target, body, "utf8");
		}
	}
	return dest;
}

/** Concatenate `surface.alwaysOn` files in declared order, separated by a blank line. */
export function alwaysOnText(surface: SurfaceSpec, tree: HarnessTree): string {
	return surface.alwaysOn.map((file) => tree[file] ?? "").join("\n\n");
}

function skillDescription(tree: HarnessTree, skillPath: string, name: string): string {
	const fm = parseFrontmatter(tree[skillPath] ?? "").frontmatter;
	const desc = (fm.description ?? "").trim().replace(/\.+$/, "");
	return desc || `the ${name} workflow applies`;
}

/**
 * Pure autotrigger repair: for each skill not mentioned in the always-on text, insert its
 * `triggerLine` into `autotriggerFile`. Lines that would push `alwaysOnText` past `alwaysOnMax`
 * are skipped and reported. Never mutates the input tree.
 */
export function autotrigger(
	surface: SurfaceSpec,
	tree: HarnessTree,
	opts?: { alwaysOnMax?: number },
): { tree: HarnessTree; added: string[]; skipped: string[] } {
	const cap = opts?.alwaysOnMax ?? surface.alwaysOnMax;
	const next: HarnessTree = { ...tree };
	const added: string[] = [];
	const skipped: string[] = [];
	for (const name of skillNames(surface, next)) {
		if (alwaysOnText(surface, next).includes(name)) continue;
		const skillPath = `${surface.skillDir}/${name}/SKILL.md`;
		const desc = skillDescription(next, skillPath, name);
		const line = surface.triggerLine.replace(/\{name\}/g, name).replace(/\{desc\}/g, desc);
		const cur = next[surface.autotriggerFile] ?? "";
		const trimmed = cur.replace(/\s+$/, "");
		const candidate = trimmed.trim() ? `${trimmed}\n${line}` : line;
		const prev = next[surface.autotriggerFile];
		next[surface.autotriggerFile] = candidate;
		if (alwaysOnText(surface, next).length > cap) {
			if (prev === undefined) delete next[surface.autotriggerFile];
			else next[surface.autotriggerFile] = prev;
			skipped.push(name);
			continue;
		}
		added.push(name);
	}
	return { tree: sortedKeys(next), added, skipped };
}

export interface ValidateTreeOptions {
	skillMaxDescChars?: number;
	alwaysOnMax?: number;
	/** Default true: require AGENTS.md (the first always-on file) to be present and non-blank. */
	requireAlwaysOn?: boolean;
}

function checkAlwaysOn(
	surface: SurfaceSpec,
	tree: HarnessTree,
	body: string,
	cap: number,
	requireNonEmpty: boolean,
	errs: string[],
): void {
	if (body.length > cap) {
		errs.push(`always-on content is ${body.length} chars, over the ${cap} cap; ${surface.alwaysOnCapReason}`);
	}
	if (requireNonEmpty) {
		const main = surface.alwaysOn[0];
		if (!main || !(tree[main] ?? "").trim()) {
			errs.push(`${main ?? "always-on file"} is missing or empty — add harness instructions or guardrails to it`);
		}
	}
}

function checkSkill(
	surface: SurfaceSpec,
	name: string,
	raw: string,
	body: string,
	skillMaxDesc: number,
	errs: string[],
): void {
	const rel = `${surface.skillDir}/${name}/SKILL.md`;
	const parsed = parseFrontmatter(raw);
	if (!parsed.hasFrontmatter) {
		errs.push(`${rel} is missing YAML frontmatter between --- lines with name and description`);
	}
	const fmName = parsed.frontmatter.name ?? "";
	if (!KEBAB_NAME_RE.test(name)) {
		errs.push(`${rel} directory name '${name}' must be kebab-case (/^[a-z0-9][a-z0-9-]*$/)`);
	}
	if (!fmName || fmName !== name) {
		errs.push(`${rel} needs frontmatter name: ${name} matching its directory (got ${JSON.stringify(fmName)})`);
	}
	const desc = (parsed.frontmatter.description ?? "").trim();
	if (!desc) {
		errs.push(`${rel} needs a non-empty 'description:' in its frontmatter, or the skill is dropped at load`);
	} else if (desc.length > skillMaxDesc) {
		errs.push(`${rel} description is ${desc.length} chars, over the ${skillMaxDesc} character limit`);
	}
	if (!parsed.body.trim()) {
		errs.push(`${rel} has an empty body after frontmatter — add the skill's instructions`);
	}
	if (!body.includes(name)) {
		errs.push(
			`skill '${name}' (${rel}) is never named in the always-on text (${surface.autotriggerFile}); ` +
				`add '${surface.triggerLine.replace(/\{name\}/g, name).replace(/\{desc\}/g, desc || "when to use it")}' or run autotrigger`,
		);
	}
}

function checkSubagent(surface: SurfaceSpec, name: string, raw: string, errs: string[]): void {
	const rel = `${surface.subagentDir}/${name}.md`;
	const parsed = parseFrontmatter(raw);
	if (!KEBAB_NAME_RE.test(name)) {
		errs.push(`${rel} name '${name}' must be kebab-case (/^[a-z0-9][a-z0-9-]*$/)`);
	}
	if (!parsed.hasFrontmatter || !(parsed.frontmatter.description ?? "").trim()) {
		errs.push(`${rel} needs a 'description:' in frontmatter so Pi can route subagent tasks`);
	}
	if (!parsed.body.trim()) {
		errs.push(`${rel} has an empty body — add the subagent's instructions`);
	}
}

/**
 * Validate a harness tree and return every problem found (empty array = valid).
 * Problems are actionable strings naming the offending path.
 */
export function validateTree(surface: SurfaceSpec, tree: HarnessTree, opts?: ValidateTreeOptions): string[] {
	const errs: string[] = [];
	const cap = opts?.alwaysOnMax ?? surface.alwaysOnMax;
	const skillMaxDesc = opts?.skillMaxDescChars ?? surface.skillMaxDescChars;
	const body = alwaysOnText(surface, tree);

	checkAlwaysOn(surface, tree, body, cap, opts?.requireAlwaysOn ?? true, errs);

	const seenNorm = new Map<string, string[]>();
	const seenContents = new Map<string, string[]>();

	for (const key of Object.keys(tree).sort()) {
		if (!isAllowed(surface, key)) {
			errs.push(
				`${key} is not on the editable ${surface.name} surface (allowed: always-on, skills, subagents, scripts${surface.allowPlugins ? ", plugins" : ""})`,
			);
			continue;
		}
		let norm: string;
		try {
			norm = normalizeRel(key);
		} catch (err) {
			errs.push(`${key} is an invalid path: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}
		if (norm !== key) {
			errs.push(`${key} is not normalized; use ${norm}`);
		}
		const group = seenNorm.get(norm) ?? [];
		group.push(key);
		seenNorm.set(norm, group);
	}

	for (const group of seenNorm.values()) {
		if (group.length > 1) errs.push(`paths collide after normalization: ${group.join(", ")}`);
	}

	for (const name of skillNames(surface, tree)) {
		checkSkill(surface, name, tree[`${surface.skillDir}/${name}/SKILL.md`] ?? "", body, skillMaxDesc, errs);
	}
	for (const name of subagentNames(surface, tree)) {
		checkSubagent(surface, name, tree[`${surface.subagentDir}/${name}.md`] ?? "", errs);
	}
	for (const rel of Object.keys(tree).sort()) {
		if (patterns(surface).script.test(rel) || patterns(surface).skillScript.test(rel)) {
			if (!tree[rel].trim()) {
				errs.push(
					`${rel} is empty — scripts must have non-empty content (scripts are never executed by the validator)`,
				);
			}
		}
	}

	// Detect case-insensitive / byte-identical duplicate file content collisions on same component kind.
	for (const [rel, content] of Object.entries(tree)) {
		if (!isAllowed(surface, rel)) continue;
		const trimmed = content.trim();
		if (!trimmed) continue;
		const paths = seenContents.get(trimmed) ?? [];
		paths.push(rel);
		seenContents.set(trimmed, paths);
	}
	for (const paths of seenContents.values()) {
		if (paths.length > 1 && paths.every((p) => p.endsWith("/SKILL.md"))) {
			errs.push(`duplicate skill content shared by: ${paths.sort().join(", ")}`);
		}
	}

	return errs.sort();
}

/** Validate the JSON hooks file when a custom surface enables `hooksFile`. */
export function checkHooks(surface: SurfaceSpec, src: string): string[] {
	if (!surface.hooksFile) return [];
	let doc: unknown;
	try {
		doc = JSON.parse(src);
	} catch (err) {
		return [`${surface.hooksFile} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`];
	}
	if (!doc || typeof doc !== "object" || Array.isArray(doc) || !("hooks" in doc)) {
		return [`${surface.hooksFile} needs a top-level {"hooks": {"<Event>": [...]}} object`];
	}
	return [];
}
