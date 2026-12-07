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
import type { SharedAttachment } from "../../core/shared-session-host.ts";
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

export interface SharedPresentation {
	stop(): void;
	/** Repaint the whole screen, for a transport that dropped frames while its relay was not reading. */
	redraw(): void;
}

/** Draw `attachment` on `terminal` until `stop()`. Requires an initialized theme (`initTheme`). */
export function presentSharedSession(attachment: SharedAttachment, terminal: Terminal): SharedPresentation {
	const ui = new TuiMainScreen(terminal);
	const chat = new Container();
	const editor = new Editor(ui, getEditorTheme());
	ui.addChild(new Text(`shared session ${attachment.sessionId}`));
	ui.addChild(chat);
	ui.addChild(editor);
	ui.setFocus(editor);

	let streaming: AssistantMessageComponent | undefined;
	const add = (component: Component) => {
		chat.addChild(component);
		// A pane shows its recent turns; the transcript stays in the session, not in the screen.
		while (chat.children.length > CHAT_LIMIT) chat.children.shift();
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
	const initial = attachment.messages();
	if (Array.isArray(initial)) for (const message of initial.slice(-CHAT_LIMIT)) addMessage(message);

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
		}
		ui.requestRender();
	});

	editor.onSubmit = (text) => {
		if (!text.trim()) return;
		editor.setText("");
		attachment.prompt(text).catch((error: unknown) => {
			add(new Text(`error: ${error instanceof Error ? error.message : String(error)}`));
			ui.requestRender();
		});
	};

	ui.start();
	return {
		stop() {
			unsubscribe();
			ui.stop();
		},
		redraw() {
			// A forced render resets the diff against the last frame, which the relay did not receive.
			ui.requestRender(true);
		},
	};
}
