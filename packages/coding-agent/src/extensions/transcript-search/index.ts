/**
 * Opt-in `transcript-search` extension exposing `search_session_history` (inactive by default).
 * Pure helpers (`parseSessionJsonl`, `redactSecrets`, `searchEntries`) are re-exported here.
 */

import { readFile } from "node:fs/promises";
import { Type } from "typebox";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { parseSessionJsonl, type SearchMatch, searchEntries } from "./search.ts";

export {
	parseSessionJsonl,
	redactSecrets,
	type SearchMatch,
	type SearchOptions,
	searchEntries,
	type TranscriptEntry,
} from "./search.ts";

export type TranscriptReader = (path: string) => Promise<string> | string;

export interface TranscriptSearchOptions {
	/** Injected file reader; defaults to `node:fs/promises` `readFile` on the explicit params path. */
	readFile?: TranscriptReader;
}

const defaultReader: TranscriptReader = (path) => readFile(path, "utf-8");

function formatMatches(matches: SearchMatch[]): string {
	if (matches.length === 0) return "No matching transcript messages found.";
	return matches
		.map((m, i) => {
			const ts = m.timestamp ? ` ${m.timestamp}` : "";
			return `${i + 1}. [line ${m.line} · ${m.role}${ts} · score ${m.score.toFixed(3)}] ${m.snippet}`;
		})
		.join("\n");
}

export function createTranscriptSearchExtension(options: TranscriptSearchOptions = {}): ExtensionFactory {
	const reader = options.readFile ?? defaultReader;
	return (pi) => {
		pi.registerTool({
			name: "search_session_history",
			label: "Search session history",
			description:
				"Search a Pi session .jsonl transcript file at an explicit path. Returns ranked, secret-redacted snippets.",
			defaultActive: false,
			parameters: Type.Object({
				path: Type.String({ description: "Explicit path to the session .jsonl file to search" }),
				query: Type.String({ description: "Search query (one or more terms)" }),
				maxResults: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of matches to return" })),
				caseSensitive: Type.Optional(Type.Boolean({ description: "Match terms case-sensitively (default false)" })),
				role: Type.Optional(Type.String({ description: "Restrict matches to a role such as user or assistant" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
				try {
					const raw = await reader(params.path);
					const entries = parseSessionJsonl(raw);
					const matches = searchEntries(entries, params.query, {
						maxResults: params.maxResults,
						caseSensitive: params.caseSensitive,
						role: params.role,
					});
					return {
						content: [{ type: "text" as const, text: formatMatches(matches) }],
						details: { path: params.path, count: matches.length, matches },
					};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return {
						content: [{ type: "text" as const, text: `Failed to search transcript: ${message}` }],
						details: { path: params.path, count: 0, error: message },
						isError: true,
					};
				}
			},
		});

		pi.on?.("session_before_unload", () => undefined);
	};
}

export default createTranscriptSearchExtension();
