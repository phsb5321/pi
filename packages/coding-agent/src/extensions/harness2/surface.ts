// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Ported from google-research/harness2 (harness2/core/tree.py SurfaceSpec),
// arXiv:2610.14224, adapted to Pi-native project files.

/** Kebab-case component name rule for skills, subagents, and extensions. */
export const KEBAB_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Safe single filename for deterministic scripts under scriptDir. */
export const SCRIPT_FILENAME_RE = /^[A-Za-z0-9._-]+\.[a-z0-9]+$/;

/**
 * Describes the editable harness surface: where c1..c8 components live, their caps, and templates.
 * c1/c2 always-on rules, c5 subagents, c6 skills, c7 scripts, and optionally c8 plugin manifests.
 */
export interface SurfaceSpec {
	/** Surface identifier (used in prompts and error context). */
	name: string;
	/** Files always loaded into the prompt (c1/c2), in concatenation order. */
	alwaysOn: string[];
	/** Maximum character length of alwaysOnText. */
	alwaysOnMax: number;
	/** Human-readable reason for alwaysOnMax, surfaced in validation errors. */
	alwaysOnCapReason: string;
	/** Directory containing `<kebab-name>/SKILL.md` skills (c6). */
	skillDir: string;
	/** Maximum allowed skill `description` length in characters. */
	skillMaxDescChars: number;
	/** Directory containing `<kebab-name>.md` subagent definitions (c5). */
	subagentDir: string;
	/** Directory containing deterministic scripts (c7); never executed by validation. */
	scriptDir: string;
	/** Directory for `.ts` extensions (c8); only validated when allowPlugins is true. */
	pluginDir: string | null;
	/** Whether c8 extension entry files are part of the editable surface. Default false. */
	allowPlugins?: boolean;
	/** Optional hooks JSON file path on the surface. Default null for Pi. */
	hooksFile: string | null;
	/** Always-on file into which autotrigger inserts missing skill trigger lines. */
	autotriggerFile: string;
	/** Trigger line template supporting `{name}` and `{desc}` placeholders. */
	triggerLine: string;
	/** Placeholder files materialized when writeTree `stubs` is true (path, content). */
	stubs: Array<[string, string]>;
}

export interface PiSurfaceOptions {
	/**
	 * Allow `.pi/extensions/<kebab-name>/index.ts` paths in the surface.
	 * Disabled by default: library entries are untrusted generated content and plugin code runs
	 * in-process with full host privileges, so generated c8 code must never auto-load without review.
	 * Even when enabled, isAllowed/writeTree only read and write text — nothing executes it.
	 */
	allowPlugins?: boolean;
	alwaysOnMax?: number;
}

/** Build a fresh Pi SurfaceSpec with optional overrides. */
export function createPiSurface(options: PiSurfaceOptions = {}): SurfaceSpec {
	return {
		name: "pi",
		alwaysOn: ["AGENTS.md", "RULES.md"],
		alwaysOnMax: options.alwaysOnMax ?? 32_000,
		alwaysOnCapReason:
			"AGENTS.md and RULES.md are loaded into every turn's system prompt; move detail into on-demand skills",
		skillDir: ".pi/skills",
		skillMaxDescChars: 1024,
		subagentDir: ".pi/agents",
		scriptDir: ".pi/scripts",
		pluginDir: ".pi/extensions",
		allowPlugins: options.allowPlugins ?? false,
		hooksFile: null,
		autotriggerFile: "AGENTS.md",
		triggerLine: "- Skill `{name}`: {desc}",
		stubs: [],
	};
}

/**
 * Default Pi harness surface:
 * - AGENTS.md (c1 procedure + c2 guardrails) and RULES.md (c2 standing rules) are always-on.
 * - .pi/skills/<kebab>/SKILL.md (+ scripts/) are c6 on-demand skills.
 * - .pi/agents/<kebab>.md are c5 subagents.
 * - .pi/scripts/<name>.<ext> are c7 deterministic scripts (validated as text only).
 * - hooksFile is null and c8 plugins are off by default so untrusted library trees cannot
 *   inject executable .ts extensions into Pi's startup path.
 */
export const PI_SURFACE: SurfaceSpec = createPiSurface();
