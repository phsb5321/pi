// diagnose-before-retry: append a hypothesis-nudge when the same bash command fails ≥ N times.
import type { ExtensionAPI, ToolResultEvent } from "../../core/extensions/types.ts";

export const NUDGE_MAX_CHARS = 400;
// Hard cap: evict oldest inserted key when map exceeds this size.
const MAP_CAP = 500;

export function normalizeCommand(s: unknown): string {
	if (typeof s !== "string") return "";
	return s.replace(/\s+/g, " ").trim();
}

export function nudgeText(n: number): string {
	return (
		`The command has failed ${n} times in a row. Before editing again, state 2-3 competing ` +
		`hypotheses for the failure, then run the single check that best separates them.`
	);
}

export function registerDiagnose(pi: ExtensionAPI, minStreak: number): void {
	const streaks = new Map<string, number>();

	pi.on("session_start", () => {
		streaks.clear();
	});

	pi.on("tool_result", (event: ToolResultEvent) => {
		try {
			if (pi.getFlag("diagnose-before-retry") !== true) return undefined;
			if (event.toolName !== "bash") return undefined;
			const command = (event.input as Record<string, unknown>).command;
			if (typeof command !== "string") return undefined;
			const key = normalizeCommand(command);
			if (!key) return undefined;

			if (event.isError !== true) {
				streaks.delete(key);
				return undefined;
			}

			if (streaks.size >= MAP_CAP && !streaks.has(key)) {
				const oldest = streaks.keys().next().value;
				if (oldest !== undefined) streaks.delete(oldest);
			}

			const n = (streaks.get(key) ?? 0) + 1;
			streaks.set(key, n);
			if (n < minStreak) return undefined;

			const original = Array.isArray(event.content) ? event.content : [];
			const result: Record<string, unknown> = {
				content: [...original, { type: "text", text: nudgeText(n) }],
				isError: true,
			};
			if (event.structuredContent !== undefined) {
				result.structuredContent = event.structuredContent;
			}
			return result;
		} catch {
			return undefined;
		}
	});
}
