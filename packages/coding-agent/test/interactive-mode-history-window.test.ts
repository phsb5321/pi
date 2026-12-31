import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { type Component, Container, ScrollView, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { renderLayoutFrame } from "../../tui/src/layout.ts";
import { resolveScrollSourceLines, resolveSelectionSourceLines } from "../../tui/src/selection-window.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import {
	HistoryContainer,
	LazyHistoryRow,
	TranscriptDocument,
} from "../src/modes/interactive/components/history-window.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const WIDTH = 120;
const HEIGHT = 40;
const USAGE: Usage = {
	...Object.fromEntries(
		(["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const).map((key) => [key, 0]),
	),
	cost: Object.fromEntries(
		(["input", "output", "cacheRead", "cacheWrite", "total"] as const).map((key) => [key, 0]),
	) as Usage["cost"],
};
const WORDS =
	"alpha beta gamma delta epsilon zeta theta kappa lambda sigma build check deploy module option path value seat pane memory".split(
		" ",
	);

/** Deterministic synthetic transcript: user, assistant + bash call, 6 KB tool result, assistant reply. */
function syntheticSession(targetBytes: number): SessionEntry[] {
	let seed = 20261204;
	const random = () => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed / 2147483648;
	};
	const text = (bytes: number) => {
		let out = "";
		while (out.length < bytes)
			out += `${WORDS[Math.floor(random() * WORDS.length)]}${random() < 0.08 ? "\n\n" : " "}`;
		return out.slice(0, bytes);
	};
	const messages: AgentMessage[] = [];
	let bytes = 0;
	for (let turn = 0; bytes < targetBytes; turn++) {
		const id = `call-${turn}`;
		const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
			({
				role: "assistant",
				content,
				api: "openai-completions",
				provider: "synthetic",
				model: "synthetic",
				usage: USAGE,
				stopReason,
				timestamp: turn,
			}) satisfies AssistantMessage;
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: id,
			toolName: "bash",
			content: [{ type: "text", text: text(6000) }],
			isError: false,
			timestamp: turn,
		};
		messages.push(
			{ role: "user", content: [{ type: "text", text: text(300) }], timestamp: turn },
			assistant(
				[
					{ type: "text", text: text(600) },
					{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${text(60).replace(/\s+/g, " ")}` } },
				],
				"toolUse",
			),
			result,
			assistant([{ type: "text", text: text(1200) }], "stop"),
		);
		bytes += 8300;
	}
	let parentId: string | null = null;
	return messages.map((message, index) => {
		const entry: SessionEntry = {
			type: "message",
			id: `e${index}`,
			parentId,
			timestamp: "2026-12-04T00:00:00Z",
			message,
		};
		parentId = entry.id;
		return entry;
	});
}

type Proto = Record<string, (...args: unknown[]) => unknown>;

/** The InteractiveMode state the history renderer touches, with the real prototype methods. */
function createTranscript(chatContainer: Container, document: Container) {
	const proto = InteractiveMode.prototype as unknown as Proto;
	const self: Record<string, unknown> = {
		chatContainer,
		pendingTools: new Map(),
		footer: { invalidate: vi.fn() },
		ui: { requestRender: vi.fn() } as unknown as TUI,
		editor: { addToHistory: vi.fn() },
		settingsManager: {
			getShowImages: () => false,
			getImageWidthCells: () => 60,
			getCodeBlockIndent: () => "  ",
			getShowLinkUrls: () => false,
			getNotices: () => ({ cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: false }),
		},
		sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
		session: { retryAttempt: 0 },
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "Thinking...",
		outputPad: 1,
		updateEditorBorderColor: vi.fn(),
		getRegisteredToolDefinition: () => undefined,
		getMarkdownTransformers: () => [],
	};
	for (const name of [
		"renderSessionEntries",
		"renderSessionItems",
		"addMessageToChat",
		"createToolCallComponent",
		"getMarkdownThemeWithSettings",
		"getUserMessageText",
	]) {
		self[name] = proto[name]!;
	}
	document.addChild(chatContainer);
	const scroll = new ScrollView(document, { follow: "end", primary: true });
	return {
		scroll,
		load: (entries: SessionEntry[]) =>
			(self.renderSessionEntries as (entries: SessionEntry[]) => void).call(self, entries),
	};
}

/** History message components currently alive in the chat: the memory every resumed seat pays for. */
function liveHistoryComponents(chat: Container): number {
	let count = 0;
	for (const child of chat.children) {
		const live: Component | undefined = child instanceof LazyHistoryRow ? child.live : child;
		if (
			live instanceof AssistantMessageComponent ||
			live instanceof ToolExecutionComponent ||
			live instanceof UserMessageComponent
		) {
			count++;
		}
	}
	return count;
}

function windowed(entries: SessionEntry[]) {
	const chat = new HistoryContainer();
	const document = new TranscriptDocument();
	const transcript = createTranscript(chat, document);
	document.setWindowing(transcript.scroll);
	transcript.load(entries);
	return { chat, document, scroll: transcript.scroll };
}

function eager(entries: SessionEntry[]) {
	const chat = new Container();
	const document = new Container();
	const transcript = createTranscript(chat, document);
	transcript.load(entries);
	return { chat, document, scroll: transcript.scroll };
}

describe("fullscreen transcript history window", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("a resumed 10 MB transcript keeps only the rows near the viewport alive", () => {
		const entries = syntheticSession(10 * 1024 * 1024);
		const { chat, scroll } = windowed(entries);
		renderLayoutFrame(scroll, WIDTH, HEIGHT, () => {});
		const messages = entries.length;
		expect(messages).toBeGreaterThan(4000);
		// Viewport 40 rows plus a margin of 40 + 64 rows on each side.
		expect(liveHistoryComponents(chat)).toBeLessThanOrEqual(60);

		scroll.scrollTo(Math.floor(scroll.viewportHeight * 50));
		renderLayoutFrame(scroll, WIDTH, HEIGHT, () => {});
		expect(liveHistoryComponents(chat)).toBeLessThanOrEqual(60);
	});

	test("paints, scrolls, copies and searches exactly like the eager transcript", () => {
		const entries = syntheticSession(400 * 1024);
		const lazy = windowed(entries);
		const reference = eager(entries);
		const lazyFrame = renderLayoutFrame(lazy.scroll, WIDTH, HEIGHT, () => {});
		const referenceFrame = renderLayoutFrame(reference.scroll, WIDTH, HEIGHT, () => {});
		expect(lazyFrame.lines).toEqual(referenceFrame.lines);
		expect(liveHistoryComponents(lazy.chat)).toBeLessThan(liveHistoryComponents(reference.chat));

		// A pure scroll reuses the previous frame's output; rows that come into view must still be real.
		for (const top of [0, 1234, 2500]) {
			lazy.scroll.scrollTo(top);
			reference.scroll.scrollTo(top);
			const scrolled = renderLayoutFrame(lazy.scroll, WIDTH, HEIGHT, () => {}, lazyFrame.renderCache);
			const expected = renderLayoutFrame(reference.scroll, WIDTH, HEIGHT, () => {});
			expect(scrolled.lines).toEqual(expected.lines);
			const source = reference.document.render(WIDTH);
			expect(resolveSelectionSourceLines(scrolled, lazy.scroll, 0, source.length - 1)).toEqual(source);
			expect(resolveScrollSourceLines(scrolled, lazy.scroll)).toEqual(source);
		}
	});

	test("the regular renderer keeps every history row real", () => {
		const entries = syntheticSession(100 * 1024);
		const { chat, document } = windowed(entries);
		document.setWindowing(undefined);
		const lines = document.render(WIDTH);
		expect(lines).not.toContain("\u0000");
		expect(liveHistoryComponents(chat)).toBe(entries.length);
	});
});
