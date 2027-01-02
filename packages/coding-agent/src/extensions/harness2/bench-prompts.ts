/**
 * `BenchPrompts`: the task-shaped text the Harness² prompts interpolate, and the Answer-Free
 * guard that keeps measurement language out of it.
 *
 * Ported from Google Research's Harness² (`harness2/core/spec.py`, `BenchPrompts.__post_init__`).
 * Copyright 2026 Google LLC, licensed under the Apache License, Version 2.0
 * (https://www.apache.org/licenses/LICENSE-2.0).
 */

/** The benchmark-shaped slots every Harness² prompt interpolates. Never carries a measurement. */
export interface BenchPrompts {
	/** What the practitioner needs done, in their words. */
	work: string;
	/** The grouping unit a harness is stored under: practice area, role, sector. */
	domainWord?: string;
	/** Extra levers for the INVARIANT dimension (how the agent works). */
	invLevers?: string;
	/** Extra levers for the DOMAIN dimension (what a practitioner knows). */
	domLevers?: string;
	/** What good process looks like on this work. */
	yardstick?: string;
	/** What the work produces: "deliverable", "report", "spreadsheet". */
	deliverableWord?: string;
	/** Domain and task lens shown to both the improver and the selector. */
	domainGuidance?: string;
	/** What correctness means for this artifact family, shown to the selector only. */
	selectionChecks?: string;
	/** A leading selection criterion that outranks delivery. */
	selectionLead?: string;
	/** `"full"` keeps the conformance criterion; `"off"` drops it for the value tail. */
	selectionConformance?: "full" | "off";
}

/** Words that turn a description of the work into a description of its measurement. */
export const FORBIDDEN_PROMPT_WORDS = ["benchmark", "evaluation", "grader", "rubric", "score"] as const;

/** The `BenchPrompts` fields a model sees verbatim, and which the guard therefore covers. */
const GUARDED_FIELDS = [
	"work",
	"invLevers",
	"domLevers",
	"yardstick",
	"domainGuidance",
	"selectionChecks",
] as const satisfies readonly (keyof BenchPrompts)[];

/** Every Answer-Free violation in `bp`, one message per offending field and word. */
export function assertAnswerFreePrompts(bp: BenchPrompts): string[] {
	const problems: string[] = [];
	for (const field of GUARDED_FIELDS) {
		const value = bp[field];
		if (value === undefined) {
			continue;
		}
		const lowered = value.toLowerCase();
		for (const word of FORBIDDEN_PROMPT_WORDS) {
			if (lowered.includes(word)) {
				problems.push(`BenchPrompts.${field} describes measurement, not the work (found "${word}")`);
			}
		}
	}
	return problems;
}

/** Throw unless `bp` describes the work only. Call it before building any prompt. */
export function validateBenchPrompts(bp: BenchPrompts): void {
	if (bp.work.trim() === "") {
		throw new Error("BenchPrompts.work must say what the practitioner needs; it is empty");
	}
	const problems = assertAnswerFreePrompts(bp);
	if (problems.length > 0) {
		throw new Error(problems.join("\n"));
	}
}

/** The domain word to interpolate, defaulted the way Harness² defaults it. */
export function domainWordOf(bp: BenchPrompts): string {
	const word = bp.domainWord?.trim() ?? "";
	return word === "" ? "domain" : word;
}

/** The deliverable word to interpolate, defaulted the way Harness² defaults it. */
export function deliverableWordOf(bp: BenchPrompts): string {
	const word = bp.deliverableWord?.trim() ?? "";
	return word === "" ? "deliverable" : word;
}
