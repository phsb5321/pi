/**
 * work-discipline: five measured harness behaviors as individually-toggleable built-in extension.
 * All mechanisms default OFF; each requires its corresponding CLI flag or enabledFeatures option.
 *
 * Flags:
 *   --flag work-discipline-rules     — append GUIDELINES to promptGuidelines (BET4)
 *   --flag diagnose-before-retry     — nudge after repeated bash failures (BET1)
 *   --flag result-spill              — spill oversized tool results to disk (BET2)
 *   --flag lessons-after-refusal     — inject LESSONS.md workflow (Wave 9)
 *   --flag scope-nudge               — re-prompt when model defers work (scope-nudge)
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { registerDiagnose } from "./diagnose.ts";
import { registerLessons } from "./lessons.ts";
import { registerRules } from "./rules.ts";
import { registerScopeNudge } from "./scope-nudge.ts";
import { defaultSpillOptions, registerSpill } from "./spill.ts";

export type FeatureKey = "rules" | "diagnose" | "spill" | "lessons" | "scopeNudge";

export interface WorkDisciplineOptions {
	/** Override individual mechanisms without CLI flags (useful in tests). */
	enabledFeatures?: Partial<Record<FeatureKey, boolean>>;
	/** Minimum consecutive failures before diagnose-before-retry fires (default: 2). */
	diagnoseMinStreak?: number;
	/** Chars before a result is spilled to disk (default: 8000). */
	spillThresholdChars?: number;
	/** Chars of head+tail kept in context after spilling (default: 4000). */
	previewChars?: number;
	/** Directory for spilled files (default: $PI_SCRATCH_DIR/tool-spill or os.tmpdir()/tool-spill). */
	spillDir?: string;
	/** Extract failure lines when spilling (default: true). */
	failingOnly?: boolean;
	/** Tools skipped by result-spill (default: ["read","bash"]). */
	skipTools?: string[];
	/** Working directory for LESSONS.md lookup (default: process.cwd()). */
	cwd?: string;
	/** Warn about grader tree cleanliness in lessons section (default: true). */
	lessonsGraderCaution?: boolean;
}

export function createWorkDisciplineExtension(options: WorkDisciplineOptions = {}): ExtensionFactory {
	return (pi) => {
		const enabled = options.enabledFeatures ?? {};

		// Register all 5 flags (all opt-in, no default).
		pi.registerFlag("work-discipline-rules", {
			description: "Append work-discipline guidelines to the system prompt on every run",
			type: "boolean",
		});
		pi.registerFlag("diagnose-before-retry", {
			description: "Nudge the model to state hypotheses when the same bash command fails repeatedly",
			type: "boolean",
		});
		pi.registerFlag("result-spill", {
			description: "Spill oversized tool results to disk, keeping head+tail+failure lines in context",
			type: "boolean",
		});
		pi.registerFlag("lessons-after-refusal", {
			description: "Inject LESSONS.md instructions and current lessons into the system prompt",
			type: "boolean",
		});
		pi.registerFlag("scope-nudge", {
			description: "Re-prompt the model once when it ends a turn by deferring work to the user",
			type: "boolean",
		});

		// Wrap getFlag so options.enabledFeatures overrides (OR) CLI flags for tests.
		const getFeature = (flagName: string, featureKey: FeatureKey): boolean => {
			if (enabled[featureKey] === true) return true;
			return pi.getFlag(flagName) === true;
		};

		// Shim pi so each mechanism's own pi.getFlag calls pick up enabledFeatures.
		const shimmedPi = new Proxy(pi, {
			get(target, prop) {
				if (prop === "getFlag") {
					return (name: string): boolean | string | undefined => {
						if (name === "work-discipline-rules") return getFeature("work-discipline-rules", "rules");
						if (name === "diagnose-before-retry") return getFeature("diagnose-before-retry", "diagnose");
						if (name === "result-spill") return getFeature("result-spill", "spill");
						if (name === "lessons-after-refusal") return getFeature("lessons-after-refusal", "lessons");
						if (name === "scope-nudge") return getFeature("scope-nudge", "scopeNudge");
						return target.getFlag(name);
					};
				}
				const val = target[prop as keyof typeof target];
				return typeof val === "function" ? (val as (...a: unknown[]) => unknown).bind(target) : val;
			},
		});

		pi.on?.("session_before_unload", () => undefined);

		registerRules(shimmedPi);

		registerDiagnose(shimmedPi, options.diagnoseMinStreak ?? 2);

		const spillOpts = defaultSpillOptions();
		if (options.spillThresholdChars !== undefined) spillOpts.spillThresholdChars = options.spillThresholdChars;
		if (options.previewChars !== undefined) spillOpts.previewChars = options.previewChars;
		if (options.spillDir !== undefined) spillOpts.spillDir = options.spillDir;
		if (options.failingOnly !== undefined) spillOpts.failingOnly = options.failingOnly;
		if (options.skipTools !== undefined) spillOpts.skipTools = options.skipTools;
		if (spillOpts.spillDir === join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "tool-spill") && !options.spillDir) {
			// keep default — already set above
		}
		registerSpill(shimmedPi, spillOpts);

		const effectiveCwd = options.cwd ?? process.cwd();
		registerLessons(shimmedPi, effectiveCwd, options.lessonsGraderCaution !== false);

		registerScopeNudge(shimmedPi);
	};
}

export default createWorkDisciplineExtension();
