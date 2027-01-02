/**
 * Pure maintenance corpus packing ported from OpenCode's HomeMemoryPlugin.
 *
 * OpenCode runs daily maintenance inside an explicit maintenance session behind a single-flight
 * lock, never during plugin setup ("Plugin setup must not take this lock: a tick holding it prompts
 * the home location, whose activation would wait on it"). Pi's port performs NO background model
 * runs: these pure helpers only format/pack transcripts for an explicitly requested summary, and
 * `isMaintenanceSession` guards against feeding maintenance transcripts back into the corpus.
 */

import { headTailClip, MESSAGE_LIMIT } from "./workspace.ts";

export const SESSION_LIMIT = 40_000;
export const TOTAL_LIMIT = 200_000;
export const MAINTENANCE_METADATA_KEY = "homeMemoryMaintenance";

/** True when session metadata marks a maintenance run (must be excluded from future corpora). */
export function isMaintenanceSession(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
	return metadata?.[MAINTENANCE_METADATA_KEY] === true;
}

/** OpenCode-compatible head/tail clip (`cut`) with Pi's surrogate-safe `[... N chars omitted ...]` marker. */
export function cut(text: string): string {
	return headTailClip(text, MESSAGE_LIMIT);
}

/**
 * Pack session transcripts within `SESSION_LIMIT` per session and `TOTAL_LIMIT` overall.
 * Sessions are visited oldest-first as given; once adding a whole session would exceed
 * `TOTAL_LIMIT`, remaining sessions are skipped (matching OpenCode's `reduce` budget rule).
 */
export interface MaintenanceCorpusSession {
	id: string;
	text: string;
	directory?: string;
	messages?: Array<{ role?: string; text: string }>;
}

export function packMaintenanceCorpus(
	sessions: MaintenanceCorpusSession[],
	options: { sessionLimit?: number; totalLimit?: number } = {},
): string {
	const sessionLimit = options.sessionLimit ?? SESSION_LIMIT;
	const totalLimit = options.totalLimit ?? TOTAL_LIMIT;
	const sections: string[] = [];
	let used = 0;

	for (const session of sessions) {
		const raw = session.messages
			? session.messages.map((m) => `${m.role ?? "user"}: ${headTailClip(m.text, MESSAGE_LIMIT)}`).join("\n")
			: session.text;
		const clipped = headTailClip(raw, sessionLimit);
		const safeId = session.id.replaceAll('"', "'").replaceAll("<", "").replaceAll(">", "");
		const safeDir = (session.directory ?? "").replaceAll('"', "'").replaceAll("<", "").replaceAll(">", "");
		const section = `<conversation id="${safeId}" directory="${safeDir}">\n${clipped}\n</conversation>`;
		if (used + section.length > totalLimit) continue;
		sections.push(section);
		used += section.length + 2;
	}
	return sections.join("\n\n");
}
