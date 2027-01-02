// Pure timeline aggregation and markdown rendering for the session-timeline extension.

export interface TimelinePrompt {
	index: number;
	preview: string;
	timestamp?: number;
}

export interface Timeline {
	turnCount: number;
	userPrompts: TimelinePrompt[];
	editedFiles: Record<string, number>;
	bashCommandCount: number;
	toolCallCounts: Record<string, number>;
	errorToolResults: number;
	compactions: number;
}

interface ContentBlock {
	type?: string;
	text?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

interface LooseMessage {
	role?: string;
	content?: unknown;
	timestamp?: number;
	isError?: boolean;
}

interface LooseEntry {
	type?: string;
	summary?: string;
	customType?: string;
	data?: unknown;
	message?: LooseMessage;
}

const EDIT_TOOLS = new Set(["edit", "write", "patch"]);
const PREVIEW_LIMIT = 120;

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as ContentBlock[]) {
		if (block && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function makePreview(text: string): string {
	const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
	return firstLine.trim().slice(0, PREVIEW_LIMIT);
}

function recordToolCall(block: ContentBlock, timeline: Timeline): void {
	if (block.type !== "toolCall" || typeof block.name !== "string" || block.name === "") return;
	timeline.toolCallCounts[block.name] = (timeline.toolCallCounts[block.name] ?? 0) + 1;
	if (block.name === "bash") timeline.bashCommandCount++;
	if (EDIT_TOOLS.has(block.name)) {
		const rawPath = block.arguments?.path;
		const path = typeof rawPath === "string" && rawPath.trim() !== "" ? rawPath : "unknown";
		timeline.editedFiles[path] = (timeline.editedFiles[path] ?? 0) + 1;
	}
}

/** Aggregate session entries into a pure timeline summary. */
export function buildTimeline(entries: unknown[]): Timeline {
	const timeline: Timeline = {
		turnCount: 0,
		userPrompts: [],
		editedFiles: {},
		bashCommandCount: 0,
		toolCallCounts: {},
		errorToolResults: 0,
		compactions: 0,
	};

	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as LooseEntry;
		if (entry.type === "compaction") {
			timeline.compactions++;
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const preview = makePreview(textFromContent(msg.content));
			if (preview === "") continue;
			const prompt: TimelinePrompt = { index: timeline.userPrompts.length + 1, preview };
			if (typeof msg.timestamp === "number") prompt.timestamp = msg.timestamp;
			timeline.userPrompts.push(prompt);
			timeline.turnCount++;
		} else if (msg.role === "assistant") {
			timeline.turnCount++;
			if (Array.isArray(msg.content)) {
				for (const block of msg.content as ContentBlock[]) {
					if (block && typeof block === "object") recordToolCall(block, timeline);
				}
			}
		} else if (msg.role === "toolResult" && msg.isError === true) {
			timeline.errorToolResults++;
		}
	}
	return timeline;
}

/** Render a compact markdown report of the session timeline. */
export function renderTimelineMarkdown(timeline: Timeline, maxPrompts = 15): string {
	const lines = [
		"## Session timeline",
		"",
		`**${timeline.userPrompts.length}** prompts · **${timeline.bashCommandCount}** bash commands · **${Object.keys(timeline.editedFiles).length}** edited files`,
		"",
		`Turns: ${timeline.turnCount} · Errors: ${timeline.errorToolResults} · Compactions: ${timeline.compactions}`,
	];

	const topFiles = Object.entries(timeline.editedFiles).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	if (topFiles.length > 0) {
		lines.push("", "### Edited files");
		for (const [path, count] of topFiles) {
			lines.push(`- ${path} (${count})`);
		}
	}

	const prompts = timeline.userPrompts.slice(0, Math.max(0, maxPrompts));
	if (prompts.length > 0) {
		lines.push("", "### User prompts");
		for (const prompt of prompts) {
			lines.push(`${prompt.index}. ${prompt.preview}`);
		}
	}
	return lines.join("\n");
}
