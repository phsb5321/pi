// Prompt builders for bounded replacement-style compaction summaries.

export const REQUIRED_SECTIONS = [
	"## Goal",
	"## Constraints",
	"## Progress",
	"## Decisions",
	"## Next steps",
	"## Critical context",
] as const;

/** Maximum paths to list per file-ops category (keeps prompt budget bounded). */
const MAX_FILE_LIST = 200;

export function buildCompactionSystemPrompt(maxChars: number): string {
	return [
		"You maintain a compact working summary of a coding session so the session can continue.",
		"Produce a REPLACEMENT summary: it supersedes any previous summary entirely.",
		"Merge the previous summary with the new conversation, dedupe repeated facts, and drop state that is obsolete.",
		"Never append a history log.",
		`Use exactly these markdown sections, in this order: ${REQUIRED_SECTIONS.join(", ")}.`,
		"Keep every section short and factual. Omit a section's details rather than exceed the length budget.",
		`Hard character budget: ${maxChars} characters total. Stay under it.`,
	].join("\n");
}

function cappedFileList(label: string, files: Iterable<string> | undefined): string {
	if (!files) return "";
	const items: string[] = [];
	for (const f of files) {
		items.push(f);
		if (items.length >= MAX_FILE_LIST) break;
	}
	if (items.length === 0) return "";
	let line = `${label}: ${items.slice(0, MAX_FILE_LIST).join(", ")}`;
	// Count extras without holding them all in memory — we already capped at MAX_FILE_LIST.
	const all = files instanceof Set ? files.size : undefined;
	if (all !== undefined && all > MAX_FILE_LIST) {
		line += `, +${all - MAX_FILE_LIST} more`;
	}
	return line;
}

export interface BuildUserPromptArgs {
	previousSummary?: string;
	customInstructions?: string;
	fileOps?: {
		read?: Iterable<string>;
		written?: Iterable<string>;
		edited?: Iterable<string>;
	};
	conversationText: string;
	maxChars: number;
}

export function buildCompactionUserPrompt(args: BuildUserPromptArgs): string {
	const { previousSummary, customInstructions, fileOps, conversationText, maxChars } = args;
	const parts: string[] = [];

	if (previousSummary) {
		parts.push(`<previous-summary>\n${previousSummary}\n</previous-summary>`);
	}

	const fileParts = [
		cappedFileList("Files read", fileOps?.read),
		cappedFileList("Files written", fileOps?.written),
		cappedFileList("Files edited", fileOps?.edited),
	].filter(Boolean);
	if (fileParts.length > 0) parts.push(fileParts.join("\n"));

	if (customInstructions) parts.push(`Extra instructions: ${customInstructions}`);

	parts.push(
		`Replace the previous summary with one summary of the conversation below. Hard limit: ${maxChars} characters.`,
	);
	parts.push(`<conversation>\n${conversationText}\n</conversation>`);

	return parts.join("\n\n");
}
