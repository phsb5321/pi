/**
 * Render one attached shared session into a remote terminal.
 *
 * The host draws the screen; the pane only relays bytes. Each attachment gets its own TUI, editor and
 * terminal size, so two panes on one host never share a screen. A redraw on attach rebuilds the chat from
 * the session's messages, so output written while no pane was attached appears on the next attach.
 *
 * ponytail: chat, streaming answer and editor only. Full InteractiveMode is not used: it owns process-wide
 * state (process.exit on quit, SIGINT/SIGCONT handlers, the process terminal). Upgrade path: make
 * InteractiveMode take an exit callback and no process signals, then mount it here.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, Editor, type Terminal, Text, TuiMainScreen } from "@earendil-works/pi-tui";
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
	}

	/** Bytes typed in the pane. */
	input(data: string): void {
		this.onInput?.(data);
	}

	/** The pane changed size. */
	resize(columns: number, rows: number): void {
		this.size = { columns, rows };
		this.onResize?.();
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}

	stop(): void {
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

export interface SharedPresentation {
	stop(): void;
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
	const rebuild = () => {
		chat.clear();
		streaming = undefined;
		for (const message of attachment.messages()) {
			if (message.role === "user") {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				chat.addChild(new UserMessageComponent(text));
			} else if (message.role === "assistant") {
				chat.addChild(new AssistantMessageComponent(message));
			}
		}
		ui.requestRender();
	};

	const unsubscribe = attachment.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "assistant") {
			streaming = new AssistantMessageComponent();
			chat.addChild(streaming);
		} else if (event.type === "message_update" && streaming && event.message.role === "assistant") {
			streaming.updateContent(event.message as AssistantMessage, true);
		} else if (event.type === "message_end" || event.type === "agent_end") {
			rebuild();
			return;
		}
		ui.requestRender();
	});

	editor.onSubmit = (text) => {
		if (!text.trim()) return;
		editor.setText("");
		attachment.prompt(text).catch((error: unknown) => {
			chat.addChild(new Text(`error: ${error instanceof Error ? error.message : String(error)}`));
			ui.requestRender();
		});
	};

	rebuild();
	ui.start();
	return {
		stop() {
			unsubscribe();
			ui.stop();
		},
	};
}
