/**
 * Render one attached shared session into a remote terminal.
 *
 * The host draws the screen; the pane only relays bytes. Each attachment gets its own TUI, editor and
 * terminal size, so two panes on one host never share a screen. A redraw on attach rebuilds the chat from
 * the session's recent messages (at most CHAT_LIMIT), so output written while no pane was attached appears on
 * the next attach. After that the screen follows events only, which also works for sessions an LRU pool evicted.
 *
 * ponytail: chat, streaming answer and editor only. Full InteractiveMode is not used: it owns process-wide
 * state (process.exit on quit, SIGINT/SIGCONT handlers, the process terminal). Upgrade path: make
 * InteractiveMode take an exit callback and no process signals, then mount it here.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Editor,
	StdinBuffer,
	type Terminal,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import type { SharedAttachment, SharedUiAnswer, SharedUiRequest } from "../../core/shared-session-host.ts";
import { AssistantMessageComponent } from "../interactive/components/assistant-message.ts";
import { UserMessageComponent } from "../interactive/components/user-message.ts";
import { getEditorTheme } from "../interactive/theme/theme.ts";

/** A Terminal whose output goes to a callback and whose input and size come from the transport. */
export class RemoteTerminal implements Terminal {
	private readonly send: (data: string) => void;
	private onInput?: (data: string) => void;
	private onResize?: () => void;
	private size: { columns: number; rows: number };

	constructor(send: (data: string) => void, columns: number, rows: number) {
		this.send = send;
		this.size = { columns, rows };
		this.keys.on("data", (sequence) => this.onInput?.(sequence));
		this.keys.on("paste", (content) => this.onInput?.(`\x1b[200~${content}\x1b[201~`));
	}

	// Like ProcessTerminal: split batched input into single key sequences and keep pastes whole, so
	// "text + Enter" sent in one write (Herdr `pane run`) is typed text followed by a submit.
	private readonly keys = new StdinBuffer({ escapeTimeout: 10 });

	/** Bytes typed in the pane. */
	input(data: string): void {
		this.keys.process(data);
	}

	/** The pane changed size. */
	resize(columns: number, rows: number): void {
		this.size = { columns, rows };
		this.onResize?.();
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
		this.send("\x1b[?2004h");
	}

	stop(): void {
		this.send("\x1b[?2004l");
		this.onInput = undefined;
		this.onResize = undefined;
	}

	async drainInput(): Promise<void> {}

	write(data: string): void {
		this.send(data);
	}

	get columns(): number {
		return this.size.columns;
	}

	get rows(): number {
		return this.size.rows;
	}

	get kittyProtocolActive(): boolean {
		return false;
	}

	moveBy(lines: number): void {
		if (lines > 0) this.send(`\x1b[${lines}B`);
		else if (lines < 0) this.send(`\x1b[${-lines}A`);
	}

	hideCursor(): void {
		this.send("\x1b[?25l");
	}

	showCursor(): void {
		this.send("\x1b[?25h");
	}

	clearLine(): void {
		this.send("\x1b[K");
	}

	clearFromCursor(): void {
		this.send("\x1b[J");
	}

	clearScreen(): void {
		this.send("\x1b[2J\x1b[H");
	}

	setTitle(title: string): void {
		this.send(`\x1b]0;${title}\x07`);
	}

	setProgress(): void {}

	setProgramStatus(): void {}
}

/** Chat components kept on a pane's screen. */
const CHAT_LIMIT = 20;

/** The key that stops the running turn in a relay pane. */
const ABORT_KEY = "\x03";

/** The question a host asks its pane, as the pane shows it. */
function questionText(request: SharedUiRequest): string {
	if (request.method === "confirm") return `? ${request.title}: ${request.message ?? "confirm?"} (y/n)`;
	if (request.method === "select") return `? ${request.title}: ${request.options.join(", ")} (number)`;
	return `? ${request.title} (text)`;
}

/** The pane's answer to a question. An unreadable answer is a refusal. */
function answerOf(request: SharedUiRequest, text: string): SharedUiAnswer {
	if (request.method === "confirm") {
		const yes = /^(y|yes|true)$/i.test(text);
		return { confirmed: yes };
	}
	if (request.method === "select") {
		const index = Number.parseInt(text, 10);
		if (Number.isInteger(index) && index >= 1 && index <= request.options.length) return { index: index - 1 };
		const found = request.options.findIndex((option) => option.toLowerCase() === text.toLowerCase());
		return { index: found >= 0 ? found : -1 };
	}
	return { text };
}

export interface SharedPresentation {
	stop(): void;
	/** Repaint the whole screen, for a transport that dropped frames while its relay was not reading. */
	redraw(): void;
}

// Weak identity is per registration, even for equal file, client and session names.
const drafts = new WeakMap<object, ReturnType<Editor["snapshotDraft"]>>();

/** Draw `attachment` on `terminal` until `stop()`. Requires an initialized theme (`initTheme`). */
export function presentSharedSession(attachment: SharedAttachment, terminal: Terminal): SharedPresentation {
	const ui = new TuiMainScreen(terminal);
	const chat = new Container();
	const editor = new Editor(ui, getEditorTheme());
	ui.addChild(new Text(`shared session ${attachment.sessionId}`));
	ui.addChild(chat);
	const key = attachment.draftKey?.();
	const saved = key && drafts.get(key);
	if (saved) editor.restoreDraft(saved);
	let stopped = false;
	ui.addChild(editor);
	ui.setFocus(editor);

	let streaming: AssistantMessageComponent | undefined;
	/** The tool rows of the running turn, by tool call id. */
	const toolRows = new Map<string, Text>();
	/** The question the host asked, waiting for the pane's answer. */
	let pendingQuestion: { request: SharedUiRequest; row: Text; text: string } | undefined;
	const add = (component: Component) => {
		chat.addChild(component);
		// A pane shows its recent turns; the transcript stays in the session, not in the screen.
		while (chat.children.length > CHAT_LIMIT) {
			const removed = chat.children.shift();
			// A tool that never finishes must not keep an off-screen row alive.
			for (const [id, row] of toolRows) if (row === removed) toolRows.delete(id);
		}
	};
	const addMessage = (message: AgentMessage) => {
		if (message.role === "user") {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			add(new UserMessageComponent(text));
		} else if (message.role === "assistant") {
			add(new AssistantMessageComponent(message));
		}
	};
	// A session evicted by an LRU pool has no messages until it is used; it starts with an empty chat.
	const initial = attachment.messages(CHAT_LIMIT);
	if (Array.isArray(initial)) for (const message of initial) addMessage(message);

	const unsubscribe = attachment.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "assistant") {
			streaming = new AssistantMessageComponent();
			add(streaming);
		} else if (event.type === "message_update" && streaming && event.message.role === "assistant") {
			streaming.updateContent(event.message as AssistantMessage, true);
		} else if (event.type === "message_end") {
			if (event.message.role === "assistant" && streaming) {
				streaming.updateContent(event.message as AssistantMessage, false);
				streaming = undefined;
			} else {
				addMessage(event.message);
			}
		} else if (event.type === "tool_execution_start") {
			// A tool row, so the pane shows what the host is running (F8).
			const row = new Text(`> ${event.toolName}`);
			toolRows.set(event.toolCallId, row);
			add(row);
		} else if (event.type === "tool_execution_end") {
			const row = toolRows.get(event.toolCallId);
			toolRows.delete(event.toolCallId);
			if (row) row.setText(`${event.isError ? "x" : "v"} ${event.toolName}`);
		} else if (event.type === "ui_request") {
			// A question from the host: the pane answers it in the editor (F8).
			if (!pendingQuestion && key) {
				if (editor.getText()) drafts.set(key, editor.snapshotDraft());
				else drafts.delete(key);
				editor.restoreDraft({
					state: { lines: [""], cursorLine: 0, cursorCol: 0 },
					pastes: new Map(),
					pasteCounter: 0,
				});
			}
			const text = questionText(event.request);
			const row = new Text(text);
			pendingQuestion = { request: event.request, row, text };
			add(row);
		}
		ui.requestRender();
	});

	editor.onSubmit = (text) => {
		const submitted = text.trim();
		if (pendingQuestion) {
			// The editor answers the host's question until it is answered (F8).
			const question = pendingQuestion;
			pendingQuestion = undefined;
			editor.setText("");
			const previous = key && drafts.get(key);
			if (previous) editor.restoreDraft(previous);
			question.row.setText(`${question.text} -> ${submitted}`);
			attachment.answer(question.request.id, answerOf(question.request, submitted));
			ui.requestRender();
			return;
		}
		if (!submitted) return;
		editor.setText("");
		// A command line reaches the host; everything else is a prompt (F8).
		const run = submitted.startsWith("/") ? attachment.command(submitted) : attachment.prompt(submitted);
		run.catch((error: unknown) => {
			add(new Text(`error: ${error instanceof Error ? error.message : String(error)}`));
			ui.requestRender();
		});
	};

	// The abort key stops the running turn in the host (F8).
	const removeInputListener = ui.addInputListener((data) => {
		if (data !== ABORT_KEY) return undefined;
		attachment.abort().catch((error: unknown) => {
			add(new Text(`error: ${error instanceof Error ? error.message : String(error)}`));
			ui.requestRender();
		});
		return { consume: true };
	});

	ui.start();
	if (key && !pendingQuestion) drafts.delete(key);
	return {
		stop() {
			if (stopped) return;
			stopped = true;
			if (key && attachment.draftKey?.() === key && !pendingQuestion) {
				if (editor.getText()) drafts.set(key, editor.snapshotDraft());
				else drafts.delete(key);
			}
			removeInputListener();
			unsubscribe();
			ui.stop();
		},
		redraw() {
			// A forced render resets the diff against the last frame, which the relay did not receive.
			ui.requestRender(true);
		},
	};
}
