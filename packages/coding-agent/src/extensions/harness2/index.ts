/**
 * Harness² entry point. The harness tree, Experience Library and extension API is exported by name;
 * every module is also exported as an `h2_*` namespace, because some of them share symbol names
 * (`HarnessTree` is declared by the tree, parse and recursion modules).
 */

export * as h2_benchPrompts from "./bench-prompts.ts";
export * as h2_extension from "./extension.ts";
export { createHarness2Extension, type Harness2ExtensionOptions } from "./extension.ts";
export * as h2_frontmatter from "./frontmatter.ts";
export { type ParsedFrontmatter, parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
export * as h2_library from "./library.ts";
export {
	createExperienceLibrary,
	type EntrySummary,
	ExperienceLibrary,
	type ExperienceLibraryOptions,
	inventoryTree,
	type LessonInput,
	type StoredLesson,
} from "./library.ts";
export * as h2_parse from "./parse.ts";
export * as h2_promptBlocks from "./prompt-blocks.ts";
export * as h2_prompts from "./prompts.ts";
export * as h2_propose from "./propose.ts";
export * as h2_recursion from "./recursion.ts";
export * as h2_select from "./select.ts";
export * as h2_selectionIndex from "./selection-index.ts";
export * as h2_surface from "./surface.ts";
export { createPiSurface, PI_SURFACE, type PiSurfaceOptions, type SurfaceSpec } from "./surface.ts";
export * as h2_tree from "./tree.ts";
export {
	alwaysOnText,
	autotrigger,
	type HarnessTree,
	isAllowed,
	normalizeRel,
	readTree,
	readTreeSync,
	skillNames,
	subagentNames,
	type ValidateTreeOptions,
	validateTree,
	writeTree,
	writeTreeSync,
} from "./tree.ts";
