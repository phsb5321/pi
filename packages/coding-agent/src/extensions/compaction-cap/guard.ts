// Validation and trimming helpers for capped compaction summaries.

import { REQUIRED_SECTIONS } from "./prompt.ts";

/** Minimum required headings count (of 6) for a valid summary. */
const MIN_HEADINGS = 4;
/** Mandatory individual headings that must always be present. */
const MANDATORY_HEADINGS = ["## Goal", "## Progress"];
/** Minimum character length to avoid refusal-like one-liners. */
const MIN_CONTENT_LENGTH = 80;

export type ValidationResult = { ok: true; summary: string } | { ok: false; reason: string };

export function validateCappedSummary(raw: string, maxChars: number, _previousSummary?: string): ValidationResult {
	const trimmed = raw.trim();

	if (trimmed.length === 0) {
		return { ok: false, reason: "empty output" };
	}
	if (trimmed.length < MIN_CONTENT_LENGTH) {
		return { ok: false, reason: `output too short (${trimmed.length} chars) — likely a refusal` };
	}

	for (const heading of MANDATORY_HEADINGS) {
		if (!trimmed.includes(heading)) {
			return { ok: false, reason: `missing mandatory section ${heading}` };
		}
	}

	const presentCount = REQUIRED_SECTIONS.filter((h) => trimmed.includes(h)).length;
	if (presentCount < MIN_HEADINGS) {
		return {
			ok: false,
			reason: `only ${presentCount} of ${REQUIRED_SECTIONS.length} required sections present (need at least ${MIN_HEADINGS})`,
		};
	}

	if (trimmed.length <= maxChars) {
		return { ok: true, summary: trimmed };
	}

	// Try section-aware trim before rejecting.
	const trimmed2 = trimSummaryToBudget(trimmed, maxChars);
	if (trimmed2.length <= maxChars) {
		return { ok: true, summary: trimmed2 };
	}

	return { ok: false, reason: `summary exceeds ${maxChars} chars even after trim` };
}

/**
 * Trim a summary to at most `maxChars` while keeping all 6 section headers.
 * Proportionally shortens the longest sections. Returns the input unchanged
 * when it already fits.
 */
export function trimSummaryToBudget(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;

	// Split into sections: each section starts at a REQUIRED_SECTIONS heading.
	const sectionStarts: Array<{ heading: string; start: number }> = [];
	for (const heading of REQUIRED_SECTIONS) {
		const idx = text.indexOf(heading);
		if (idx !== -1) sectionStarts.push({ heading, start: idx });
	}

	// Sort by position in document.
	sectionStarts.sort((a, b) => a.start - b.start);

	if (sectionStarts.length === 0) {
		// No recognizable sections — hard-cut.
		return text.slice(0, maxChars);
	}

	// Build sections as { heading, body } pairs.
	type Section = { heading: string; body: string };
	const sections: Section[] = sectionStarts.map((s, i) => {
		const bodyStart = s.start + s.heading.length;
		const bodyEnd = i + 1 < sectionStarts.length ? sectionStarts[i + 1].start : text.length;
		return { heading: s.heading, body: text.slice(bodyStart, bodyEnd) };
	});

	// Prefix text before the first section heading (e.g., intro paragraph).
	const prefix = text.slice(0, sectionStarts[0].start);

	// Iteratively trim the longest section body by 20% until total fits.
	const budget = maxChars - prefix.length - sections.reduce((s, sec) => s + sec.heading.length, 0);

	// Each section needs at least 1 char of body to stay non-empty.
	const MIN_BODY = 1;
	for (let iter = 0; iter < 200; iter++) {
		const total = sections.reduce((s, sec) => s + sec.body.length, 0);
		if (total <= budget) break;

		// Find longest section with room to trim.
		let maxIdx = -1;
		let maxLen = 0;
		for (let i = 0; i < sections.length; i++) {
			if (sections[i].body.length > MIN_BODY && sections[i].body.length > maxLen) {
				maxLen = sections[i].body.length;
				maxIdx = i;
			}
		}
		if (maxIdx === -1) break;

		// Trim to 80% of current length (at least 1 char).
		const newLen = Math.max(MIN_BODY, Math.floor(sections[maxIdx].body.length * 0.8));
		sections[maxIdx] = { ...sections[maxIdx], body: sections[maxIdx].body.slice(0, newLen) };
	}

	return prefix + sections.map((s) => s.heading + s.body).join("");
}
