/**
 * Pi's own interactive interface for a hosted seat.
 *
 * Problem: a hosted pane used to get a small stand-in screen. It refused text typed during a turn and lost it,
 * sent `!command` to the model, could not be left, and dropped everything an extension told the user.
 *
 * Solution: the seat runs the same `InteractiveMode` as a normal Pi. It starts with the session and stays with the
 * seat, not with a pane: a pane that attaches connects its terminal, and one that leaves disconnects it. So a draft,
 * queued messages, the footer and extension state survive a reattach, and extensions start once.
 *
 * Unload: when the host unloads an idle session, the interface goes with it. Only the lines of the last screen and the
 * unsent draft stay. The pane keeps showing that screen; the next key loads the session, starts the interface again
 * and is then handled as if nothing had happened.
 *
 * Failure: an error that nobody caught ends a normal Pi. Here it ends the pane of the seat it came from, and the other
 * seats go on (`endFailedSeat`).
 *
 * ponytail: a hosted seat keeps its session. `/new`, `/resume`, `/fork`, `/clone` and `/import` say so instead of
 * replacing it. Upgrade path: let the opener move a seat to another session file.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	getKeybindings,
	type ProgramStatus,
	sliceByColumn,
	type Terminal,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { AgentSessionServices } from "../../core/agent-session-services.ts";
import { SessionManager } from "../../core/session-manager.ts";
import type {
	SharedInterface,
	SharedInterfaceConnection,
	SharedInterfacePane,
} from "../../core/shared-session-host.ts";
import { type BashOperations, type BashSpawnHook, createLocalBashOperations } from "../../core/tools/bash.ts";
import { openOwnedRegular } from "../../core/trusted-directory.ts";
import { seedTerminalFocusFromHerdr } from "../../utils/herdr-focus.ts";
import { AssistantMessageComponent } from "../interactive/components/assistant-message.ts";
import { CustomEditor } from "../interactive/components/custom-editor.ts";
import { keyDisplayText } from "../interactive/components/keybinding-hints.ts";
import { UserMessageComponent } from "../interactive/components/user-message.ts";
import { InteractiveMode } from "../interactive/interactive-mode.ts";
import { onThemeChange } from "../interactive/theme/theme.ts";

type Run = <T>(action: () => T) => T;

const SHOW_LAST_SCREEN = "\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[2J";
/** Everything a program can leave switched on in a terminal: mouse, focus and paste reports, wrap, cursor, screen. */
const RESTORE_TERMINAL =
	"\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?7h\x1b[?1049l\x1b[?25h\x1b[0m";
/**
 * Frame interval of a pane that nobody looks at, unless `terminal.unfocusedRenderIntervalMs` says otherwise. One thread
 * draws every pane of the host. A pane that gets the focus is drawn at once.
 */
const UNFOCUSED_RENDER_MS = 500;
/** How often typing alone is reported as use of the session, so that it is not unloaded under a person's hands. */
const USE_REPORT_MS = 30_000;
/** What a terminal sends on its own: focus, mouse, colors, sizes and capability replies. None of it is a user. */
const TERMINAL_REPORT = /^\x1b(?:\[[IO]$|\[<|\[M|\]|P|_|\[\?|\[\d+;\d+(?:;\d+)?[tRn]$)/;

/** The end of the chat as plain lines, for a seat that comes back unloaded after a restart of the host. */
function chatLines({ terminal, messages }: SharedInterfacePane): string[] {
	const lines = messages().flatMap((message) => {
		if (message.role === "user") {
			const { content } = message;
			const text =
				typeof content === "string" ? content : content.map((c) => (c.type === "text" ? c.text : "")).join("");
			return [...new UserMessageComponent(text).render(terminal.columns)];
		}
		return message.role === "assistant" ? [...new AssistantMessageComponent(message).render(terminal.columns)] : [];
	});
	return lines.slice(-terminal.rows);
}

/** The seats whose interface runs, for a change of the theme that they share. */
const liveSeats = new Set<HostedInterface>();

function repaintSeats(): void {
	for (const seat of liveSeats) seat.repaint();
}

/** The seat that the running code belongs to. Its timers and promises keep it. */
const currentSeat = new AsyncLocalStorage<HostedInterface>();

/**
 * For the host's `uncaughtException` handler: end the pane of the seat whose code threw. Returns false when the error
 * belongs to no seat. An interface runs extension code on every frame, and the renderer itself throws on a line that
 * is too wide, so without this one bad footer would end every seat of the host.
 */
export function endFailedSeat(error: unknown): boolean {
	const seat = currentSeat.getStore();
	seat?.fail(error);
	return seat !== undefined;
}

/** The seat's terminal: the connected pane, or nothing. */
class SeatTerminal implements Terminal {
	private pane?: Terminal;
	private size = { columns: 80, rows: 24 };
	private onInput?: (data: string) => void;
	/** Enters the seat. Every key arrives here from the socket, outside of its provider scope. */
	private readonly run: Run;
	private readonly onUse: () => void;

	constructor(run: Run, onUse: () => void) {
		this.run = run;
		this.onUse = onUse;
	}

	connect(pane: Terminal): void {
		this.pane = pane;
	}

	get connected(): boolean {
		return this.pane !== undefined;
	}

	disconnect(): void {
		if (this.pane) this.size = { columns: this.pane.columns, rows: this.pane.rows };
		this.pane = undefined;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.pane?.start(
			(data) => {
				if (!TERMINAL_REPORT.test(data)) this.onUse();
				this.run(() => onInput(data));
			},
			() => this.run(onResize),
		);
	}

	/** Let go of the interface that ran here. Its handler would keep the whole unloaded session in memory. */
	forget(): void {
		this.disconnect();
		this.onInput = undefined;
	}

	/** Handle input that arrived before the interface did. */
	type(data: string): void {
		this.onInput?.(data);
	}

	stop(): void {
		this.pane?.stop();
	}

	async drainInput(maxMs?: number, idleMs?: number): Promise<void> {
		await this.pane?.drainInput(maxMs, idleMs);
	}

	write(data: string): void {
		this.pane?.write(data);
	}

	get columns(): number {
		return this.pane?.columns ?? this.size.columns;
	}

	get rows(): number {
		return this.pane?.rows ?? this.size.rows;
	}

	get kittyProtocolActive(): boolean {
		return this.pane?.kittyProtocolActive ?? false;
	}

	moveBy(lines: number): void {
		this.pane?.moveBy(lines);
	}

	hideCursor(): void {
		this.pane?.hideCursor();
	}

	showCursor(): void {
		this.pane?.showCursor();
	}

	clearLine(): void {
		this.pane?.clearLine();
	}

	clearFromCursor(): void {
		this.pane?.clearFromCursor();
	}

	clearScreen(): void {
		this.pane?.clearScreen();
	}

	setTitle(title: string): void {
		this.pane?.setTitle(title);
	}

	setProgress(active: boolean): void {
		this.pane?.setProgress(active);
	}

	setProgramStatus(status: ProgramStatus): void {
		this.pane?.setProgramStatus(status);
	}
}

type NewSession = NonNullable<Parameters<AgentSessionRuntime["newSession"]>[0]>;
type ChildRequest = NewSession & { hostedModel?: { target: string; draft?: string } };

/** The runtime the interface sees. The host owns the session, so nothing here ends or replaces it. */
class HostedSessionRuntime extends AgentSessionRuntime {
	private readonly refuse: (action: string) => void;

	constructor(session: AgentSession, services: AgentSessionServices, refuse: (action: string) => void) {
		super(session, services, () => Promise.reject(new Error("Cannot replace the current session")));
		this.refuse = refuse;
	}

	private keepSession(action: string): Promise<{ cancelled: boolean }> {
		this.refuse(action);
		return Promise.resolve({ cancelled: true });
	}

	requestChild?: (target: string, child: ChildRequest) => Promise<boolean>;

	override async newSession(options?: ChildRequest): Promise<{ cancelled: boolean }> {
		// Parity supplies the parent-bound setup. It cannot authorize anything: the relay still asks the person.
		if (
			options?.hostedModel &&
			options.parentSession === this.session.sessionFile &&
			options.setup &&
			this.requestChild
		) {
			return { cancelled: !(await this.requestChild(options.hostedModel.target, options)) };
		}
		return this.keepSession("start a new session");
	}

	override switchSession(): Promise<{ cancelled: boolean }> {
		return this.keepSession("open another session");
	}

	override fork(): Promise<{ cancelled: boolean }> {
		return this.keepSession("fork this session");
	}

	override importFromJsonl(): Promise<{ cancelled: boolean }> {
		return this.keepSession("import a session");
	}

	override async dispose(): Promise<void> {}
}

/**
 * `InteractiveMode` on a pane of the host. Everything that a normal Pi does to its own process is overridden here;
 * the rest is the same code.
 */
class HostedInteractiveMode extends InteractiveMode {
	private readonly hostedSession: AgentSession;
	private readonly enter: Run;
	private readonly leave: () => void;
	private readonly operations: BashOperations;
	private readonly relay: () => SharedInterfacePane["reopen"];
	private changing = false;
	/** Messages sent before start-up was done. */
	private readonly early: string[] = [];

	constructor(
		session: AgentSession,
		runtime: HostedSessionRuntime,
		terminal: Terminal,
		operations: BashOperations,
		enter: Run,
		leave: () => void,
		relay: () => SharedInterfacePane["reopen"],
		env: Readonly<Record<string, string>>,
	) {
		super(runtime, { terminal });
		if (runtime.services.settingsManager.getUnfocusedRenderIntervalMs() === undefined)
			this.ui.setUnfocusedRenderInterval(UNFOCUSED_RENDER_MS);
		// The constructor above asked with the host's environment, which names no pane.
		seedTerminalFocusFromHerdr(this.ui, env);
		this.hostedSession = session;
		this.operations = operations;
		this.enter = enter;
		this.leave = leave;
		this.relay = relay;
		this.requestModelChange = async (target) => {
			await this.changeModel(target);
		};
		runtime.requestChild = (target, child) => this.changeModel(target, child);
	}

	private async changeModel(target: string, child?: ChildRequest): Promise<boolean> {
		const session = this.hostedSession;
		const parent = session.sessionFile;
		const reopen = this.relay();
		if (this.changing) return false;
		this.changing = true;
		try {
			if (!parent || !reopen) throw new Error("Attach the pane with the current Pi launcher and try again");
			const changed = await reopen(target, !!child, async () => {
				if (!session.isIdle && !session.isWaitingForLane)
					throw new Error("Wait for this turn or cancel it, then retry");
				if (session.isBashRunning || session.isCompacting)
					throw new Error("Wait for the current operation and retry");
				// Same policy as Escape: queued text is recoverable but never submitted to a different model as a command.
				const queued = this.restoreQueuedMessagesToEditor();
				const resume = await session.interruptLaneWait();
				if (session.unrecordedState)
					throw new Error(`Cannot switch while ${session.unrecordedState}; finish it and retry`);
				session.sessionManager.ensureSessionFile();
				const manager = child
					? SessionManager.create(session.sessionManager.getCwd(), dirname(parent), { parentSession: parent })
					: session.sessionManager;
				if (child) {
					await child.setup?.(manager);
					manager.ensureSessionFile();
				}
				const file = manager.getSessionFile();
				if (
					!file ||
					dirname(file) !== dirname(parent) ||
					(child && (file === parent || manager.getHeader()?.parentSession !== parent))
				)
					throw new Error("Invalid child session; resume the parent");
				const draft = [child?.hostedModel?.draft, this.draft].filter(Boolean).join("\n\n");
				const id = randomUUID();
				const data = {
					file,
					parent,
					sessionId: manager.getSessionId(),
					model: target.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, ""),
					child: !!child,
					resume,
					draft,
					queued,
				};
				writeFileSync(join(dirname(file), `.pi-${id}.handoff`), JSON.stringify(data), { mode: 0o600, flag: "wx" });
				return { id, name: child ? basename(file) : undefined };
			});
			if (!changed) this.showStatus("Model change cancelled");
			return changed;
		} catch (error) {
			this.showError(`Model unchanged: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		} finally {
			this.changing = false;
		}
	}

	/**
	 * The prompt loop of `run()`, without its start-up checks: a seat cannot update the host's package. Call it after
	 * `init()`. It never ends.
	 */
	async serve(): Promise<never> {
		for (const text of this.early.splice(0)) this.editor.onSubmit?.(text);
		for (;;) {
			const text = await this.getUserInput();
			try {
				// This loop still runs in the provider scope it was started in, which a /reload has retired since.
				await this.enter(() => this.hostedSession.prompt(text));
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
		}
	}

	/** A normal Pi asks to send it again. Here the sender may be a program that saw its text leave the input box. */
	protected override handleStartupSubmit(text: string): void {
		if (!text) return;
		this.early.push(text);
		this.editor.setText("");
		this.showStatus("Startup is still in progress");
	}

	/** Quitting disconnects the pane. The session stays with the host. */
	protected override async shutdown(): Promise<void> {
		this.shutdownRequested = false;
		this.leave();
	}

	/** Signals are the host's. */
	protected override registerSignalHandlers(): void {}

	/** The idle limit ends a pane's process, and its setting would be the host's. */
	protected override startPaneTtl(): void {}

	protected override handleCtrlZ(): void {
		this.showStatus("Suspend is not available in this terminal");
	}

	/** An editor would take over the host's terminal, which is not this pane. */
	protected override async handleOpenExternalEditor(): Promise<void> {
		this.showStatus("The external editor is not available in this terminal");
	}

	/** Ends the pane of this seat (`endFailedSeat`), not the process. */
	protected override async handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> {
		throw new Error(`${prefix}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}

	protected override get bashOperations(): BashOperations {
		return this.operations;
	}

	/** A pane connected its terminal to this running interface. */
	attachTerminal(): void {
		this.ui.start();
		this.updateTerminalTitle();
		this.ui.requestRender(true);
	}

	/** The pane is gone. Everything else stays: draft, queue, footer and extension state. */
	detachTerminal(): void {
		// Printing a whole transcript for a pane that leaves would cost the host more than the pane is worth.
		this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
	}

	/** The theme file changed. */
	themeChanged(): void {
		this.ui.invalidate();
		this.updateEditorBorderColor();
		this.ui.requestRender();
	}

	/** Repaint in full, for a transport that dropped output. */
	redraw(): void {
		this.ui.requestRender(true);
	}

	/** The lines on the screen now. */
	screenLines(): string[] {
		if (this.renderer instanceof TuiMainScreen) {
			return this.renderer.captureRenderState().previousLines.slice(-this.renderer.terminal.rows);
		}
		return this.renderer.getScreenLines();
	}

	/** Text typed and not sent. */
	get draft(): string {
		return this.editor.getExpandedText?.() ?? this.editor.getText();
	}

	set draft(text: string) {
		this.editor.setText(text);
	}

	get ordinaryEditor(): boolean {
		return this.editor instanceof CustomEditor && !this.heldBy();
	}

	get pendingDialog(): boolean {
		return this.extensionDialogs.length > 0;
	}

	/** What an unload would lose here, or undefined. The session answers for itself; the seat keeps draft and screen. */
	heldBy(): string | undefined {
		if (this.changing) return "a model change is pending";
		if (this.pendingDialog || this.activeSelectorToken !== undefined) return "a dialog is open";
		if (this.compactionQueuedMessages.length > 0) return "messages wait for a compaction";
		return undefined;
	}
}

export interface HostedInterfaceOptions {
	/** Empty, private flag. A dialog title and the text typed into it may both be secrets. */
	readonly dialogMarker?: string;
	readonly draftFile?: () => string | undefined;
	/** Gives `!` commands the seat's environment, like the hosted bash tool. */
	readonly spawnHook: BashSpawnHook;
	/** Enters the seat's current provider scope. */
	readonly run?: Run;
	/** The seat's environment, which names its herdr pane. */
	readonly env?: Readonly<Record<string, string>>;
	readonly log?: (line: string) => void;
}

export class HostedInterface implements SharedInterface {
	private readonly options: HostedInterfaceOptions;
	private readonly terminal: SeatTerminal;
	/** The loaded session, or nothing while the host has it unloaded. */
	private seat?: { readonly session: AgentSession; readonly services: AgentSessionServices };
	private mode?: HostedInteractiveMode;
	private pane?: SharedInterfacePane;
	/** What stays of an unloaded seat. */
	private lastScreen: string[] = [];
	private draft = "";
	/** Keys typed while the seat is waking. Undefined when it is not. */
	private typed?: string[];
	private reportedUseAt = 0;

	constructor(options: HostedInterfaceOptions) {
		this.options = options;
		this.terminal = new SeatTerminal(this.run, () => this.reportUse());
	}

	private readonly run: Run = (action) =>
		currentSeat.run(this, () => (this.options.run ? this.options.run(action) : action()));

	/**
	 * The host loaded the seat's session: the first time, or again after an unload. Resolves when its extensions have
	 * started, or earlier when one of them asks something: only a pane can answer, and it attaches after this.
	 */
	async adopt(session: AgentSession, services: AgentSessionServices): Promise<void> {
		this.seat = { session, services };
		const started = this.start();
		let pending = true;
		started
			.finally(() => {
				pending = false;
			})
			.catch(() => {});
		while (pending && this.mode?.heldBy() === undefined) {
			await Promise.race([started, new Promise((resolve) => setTimeout(resolve, 50))]);
		}
		if (pending) started.catch((error: unknown) => this.fail(error));
		else await started;
	}

	get pendingDialog(): boolean {
		return this.mode?.pendingDialog ?? false;
	}

	/** Block the terminal before the editor, startup extensions or the cold-seat wake queue see any keys. */
	private interrupted(pane: SharedInterfacePane, marker: string): SharedInterfaceConnection {
		const { terminal } = pane;
		let connection: SharedInterfaceConnection | undefined;
		let stopped = false;
		const warn = () => {
			terminal.clearScreen();
			terminal.write("The host restart interrupted a question. The answer was not saved.\r\n");
			terminal.write(`Input blocked. Press ${keyDisplayText("tui.select.cancel")} to dismiss this warning.`);
		};
		const leave = () => {
			terminal.stop();
			terminal.write(RESTORE_TERMINAL);
		};
		terminal.write(SHOW_LAST_SCREEN);
		terminal.start((data) => {
			if (!getKeybindings().matches(data, "tui.select.cancel")) return;
			// Drop the rest of this input batch too. Detaching before acknowledgement keeps the warning.
			setImmediate(() => {
				if (stopped || connection) return;
				try {
					const file = lstatSync(marker);
					if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || file.size !== 0) {
						throw new Error("Invalid dialog marker");
					}
					unlinkSync(marker);
				} catch {
					terminal.write("\r\nCould not clear the warning. Input remains blocked.");
					return;
				}
				leave();
				connection = this.connectEditor(pane);
			});
		}, warn);
		warn();
		return {
			redraw: () => (connection ? connection.redraw() : warn()),
			stop: () => {
				stopped = true;
				if (connection) connection.stop();
				else leave();
			},
		};
	}

	connect(pane: SharedInterfacePane): SharedInterfaceConnection {
		const marker = this.options.dialogMarker;
		if (marker && lstatSync(marker, { throwIfNoEntry: false })) return this.interrupted(pane, marker);
		return this.connectEditor(pane);
	}

	saveDraft(): void {
		if (this.mode && !this.mode.ordinaryEditor) return;
		const text = this.mode?.draft ?? this.draft;
		if (!text) return;
		const file = this.options.draftFile?.();
		if (!file) {
			this.options.log?.("No private tmpfs for the unsent draft");
			return;
		}
		const fd = openOwnedRegular(file, "create", "editor draft");
		try {
			writeFileSync(fd, JSON.stringify(text));
		} finally {
			closeSync(fd);
		}
	}

	private connectEditor(pane: SharedInterfacePane): SharedInterfaceConnection {
		this.pane = pane;
		if (this.mode) this.attach(pane);
		else if (this.seat)
			this.start().then(
				() => this.attach(pane),
				(error: unknown) => this.fail(error),
			);
		else {
			if (this.lastScreen.length === 0) this.lastScreen = chatLines(pane);
			this.waitForKey(pane, SHOW_LAST_SCREEN);
		}
		return {
			redraw: () => {
				if (this.pane !== pane) return;
				if (this.mode) this.run(() => this.mode?.redraw());
				else this.paintLastScreen(pane.terminal);
			},
			stop: () => {
				if (this.pane !== pane) return;
				this.pane = undefined;
				if (this.mode) this.run(() => this.mode?.detachTerminal());
				else pane.terminal.write(RESTORE_TERMINAL);
				this.terminal.disconnect();
				pane.terminal.stop();
			},
		};
	}

	heldBy(): string | undefined {
		return this.mode?.heldBy();
	}

	release(reason: "quit" | "reload"): void {
		const { mode, pane } = this;
		this.mode = undefined;
		this.seat = undefined;
		if (mode && reason === "reload") {
			this.lastScreen = mode.screenLines();
			this.draft = mode.draft;
		}
		// First, so nothing the interface does while it stops reaches the pane: it keeps the last screen.
		this.terminal.forget();
		mode?.stop("resume-hint");
		liveSeats.delete(this);
		if (pane && reason === "reload") this.waitForKey(pane);
	}

	fail(error: unknown): void {
		const reason = error instanceof Error ? error.message : String(error);
		const detail = error instanceof Error ? (error.stack ?? reason) : reason;
		this.options.log?.(`interface of ${this.seat?.session.sessionId ?? "an unloaded seat"} failed: ${detail}`);
		const { mode, pane } = this;
		this.mode = undefined;
		this.typed = undefined;
		// Before the pane leaves, so it is not restored a second time: that would put the cursor back over the reason.
		this.pane = undefined;
		this.terminal.forget();
		liveSeats.delete(this);
		try {
			mode?.stop("resume-hint");
		} catch {
			// It failed already; what matters is that it no longer draws.
		}
		if (!pane) return;
		pane.terminal.write(`${RESTORE_TERMINAL}pi: the interface failed: ${reason}\r\n`);
		pane.leave();
	}

	repaint(): void {
		this.run(() => this.mode?.themeChanged());
	}

	private attach(pane: SharedInterfacePane): void {
		if (this.pane !== pane) return;
		// A grant has been spent by the writer. Restore text, not key events or a command, once.
		const file = this.options.draftFile?.();
		if (file && this.mode?.ordinaryEditor && lstatSync(file, { throwIfNoEntry: false })) {
			const fd = openOwnedRegular(file, "read", "editor draft");
			try {
				if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new Error("Editor draft is not private");
				let text: unknown;
				try {
					text = JSON.parse(readFileSync(fd, "utf8"));
				} catch {
					throw new Error("Invalid editor draft");
				}
				if (typeof text !== "string") throw new Error("Invalid editor draft");
				this.mode.draft = [text, this.mode.draft].filter(Boolean).join("\n\n");
				unlinkSync(file);
			} finally {
				closeSync(fd);
			}
		}
		this.terminal.connect(pane.terminal);
		this.run(() => this.mode?.attachTerminal());
	}

	private reportUse(): void {
		if (Date.now() - this.reportedUseAt < USE_REPORT_MS) return;
		this.reportedUseAt = Date.now();
		this.pane?.wake().then(
			(release) => release(),
			() => {},
		);
	}

	/** Show the last screen of an unloaded seat and wake it on the first key. */
	private waitForKey(pane: SharedInterfacePane, prepare = ""): void {
		const { terminal } = pane;
		terminal.start(
			(data) => {
				if (this.pane !== pane || TERMINAL_REPORT.test(data)) return;
				if (this.typed) {
					this.typed.push(data);
					return;
				}
				this.typed = [data];
				pane.wake().then(
					(release) => {
						// The pane may have gone meanwhile, and another one may be here. What was typed counts either way.
						if (this.pane) this.attach(this.pane);
						const typed = this.typed ?? [];
						this.typed = undefined;
						for (const key of typed) this.run(() => this.terminal.type(key));
						// The session stays loaded until the keys that woke it were handled.
						release();
					},
					(error: unknown) => this.fail(error),
				);
			},
			() => this.paintLastScreen(terminal),
		);
		if (!prepare) return;
		terminal.write(prepare);
		this.paintLastScreen(terminal);
	}

	private paintLastScreen(terminal: Terminal): void {
		// Images are left out: a terminal that did not draw them before cannot place them from one line.
		const lines = this.lastScreen.slice(-terminal.rows).map((line) => {
			const text = line.includes("\x1b_G") ? "" : line;
			return `${sliceByColumn(text, 0, terminal.columns, true)}\x1b[0m\x1b[K`;
		});
		terminal.write(`\x1b[H${lines.join("\r\n")}\x1b[J`);
	}

	/** Start the interface of the loaded session. A pane is connected to it afterwards. */
	private start(): Promise<void> {
		const { seat } = this;
		if (!seat) return Promise.reject(new Error("The seat has no session"));
		const { settingsManager } = seat.services;
		const local = createLocalBashOperations({ shellPath: settingsManager.getShellPath() });
		const bashOperations: BashOperations = {
			exec: (command, cwd, options) =>
				local.exec(command, cwd, {
					...options,
					env: this.options.spawnHook({ command, cwd, env: {} }).env,
				}),
		};
		return this.run(async () => {
			const runtime = new HostedSessionRuntime(seat.session, seat.services, (action) =>
				mode.showWarning(`Cannot ${action} here. Use /quit and restart Pi.`),
			);
			const mode: HostedInteractiveMode = new HostedInteractiveMode(
				seat.session,
				runtime,
				this.terminal,
				bashOperations,
				this.run,
				() => this.pane?.leave(),
				() => this.pane?.reopen,
				this.options.env ?? {},
			);
			this.mode = mode;
			try {
				await mode.init();
			} catch (error) {
				if (this.mode === mode) this.mode = undefined;
				throw error;
			}
			// Pi calls one function when the theme changes, and it would be this interface's: it alone would repaint, and
			// it would stay in memory after an unload.
			liveSeats.add(this);
			onThemeChange(repaintSeats);
			if (this.mode !== mode) return;
			if (this.draft) mode.draft = this.draft;
			this.draft = "";
			// Nobody looks: do not draw every frame of a turn for nothing.
			if (!this.terminal.connected) mode.detachTerminal();
			void mode.serve();
		});
	}
}
