// Turns the session's LLM messages into the evidence text the reviewer judges, plus the two readings
// the loop takes from the same messages: what the user said this round, and whether the round moved.

import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

/** Largest evidence text handed to the reviewer, in characters. */
export const MAX_EVIDENCE_CHARS = 60_000;

/** Marker every goal message carries, used to find where the current round started. */
const ROUND_MARKER = "<untrusted_objective>";

/** Shared budget for the user excerpts of one round, in characters. */
const USER_EXCERPT_BUDGET = 2_000;

/**
 * Renders the conversation as compact text, newest messages first to survive the cap. Images are named,
 * never inlined, and the system prompt is left out: it is instruction, not evidence.
 */
export function serializeEvidence(messages: readonly Message[], maxChars: number = MAX_EVIDENCE_CHARS): string {
	const lines: string[] = [];
	for (const message of messages) {
		const line = renderMessage(message);
		if (line !== undefined) lines.push(line);
	}
	const kept: string[] = [];
	let used = 0;
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index] ?? "";
		if (used + line.length > maxChars) {
			kept.unshift(`[... ${index + 1} earlier messages omitted ...]`);
			break;
		}
		used += line.length + 1;
		kept.unshift(line);
	}
	return kept.join("\n");
}

function renderMessage(message: Message): string | undefined {
	switch (message.role) {
		case "system":
			return undefined;
		case "user":
			return `user: ${renderContent(message.content)}`;
		case "assistant": {
			const parts: string[] = [];
			for (const block of message.content) {
				if (block.type === "text") parts.push(block.text);
				else if (block.type === "toolCall") parts.push(`[called tool ${block.name}]`);
			}
			return `assistant: ${parts.join("\n").trim()}`;
		}
		case "toolResult": {
			const status = message.isError ? "error" : "ok";
			return `tool result (${message.toolName}, ${status}): ${renderContent(message.content)}`;
		}
	}
}

function renderContent(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content.trim();
	const parts = content.map((block) => (block.type === "text" ? block.text : "[image omitted]"));
	return parts.join("\n").trim();
}

/**
 * The user's own messages since the current round started, oldest first, or undefined when the user did
 * not speak. Only then may the reviewer answer "paused".
 */
export function roundUserTexts(messages: readonly Message[]): string[] | undefined {
	const texts: string[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "user") continue;
		const text = renderContent(message.content);
		// Kickoff and continuation reach the model as user messages; they end the round.
		if (text.includes(ROUND_MARKER)) break;
		if (text !== "") texts.push(text);
	}
	if (texts.length === 0) return undefined;
	return excerpts(texts.reverse());
}

// Share the excerpt budget, so a long follow-up cannot push out a short stop or a later reversal.
function excerpts(texts: string[]): string[] {
	const side = Math.max(1, Math.floor(USER_EXCERPT_BUDGET / texts.length));
	return texts.map((text) => (text.length > side * 2 ? `${text.slice(0, side)}…${text.slice(-side)}` : text));
}

/**
 * Fingerprint of the work visible in the conversation: how much the assistant did, and what it last said.
 * An unchanged fingerprint between two reviews means the round produced nothing new.
 */
export function progressKey(messages: readonly Message[]): string {
	let toolResults = 0;
	let lastAssistantText = "";
	for (const message of messages) {
		if (message.role === "toolResult") toolResults++;
		if (message.role !== "assistant") continue;
		const parts: string[] = [];
		for (const block of message.content) {
			if (block.type === "text") parts.push(block.text);
			else if (block.type === "toolCall") parts.push(block.name);
		}
		const text = parts.join(" ").trim();
		if (text !== "") lastAssistantText = text;
	}
	return `${toolResults}:${lastAssistantText.slice(-500)}`;
}
