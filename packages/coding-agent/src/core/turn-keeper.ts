/**
 * Turns survive the end of their host process.
 *
 * Problem: a turn lives in the host. When the host dies, the transcript ends at the prompt or at a tool call without a
 * result. A turn that someone abandoned last week looks the same, so the next host cannot tell which seats to continue,
 * and the person sees an idle seat with no hint that work was cut.
 *
 * Solution: `TurnJournal` keeps one small file per seat, written when a turn starts and removed when it ends. A file that
 * is still there when the seat is loaded again means that the turn was cut. `TurnKeeper` writes the files for the loaded
 * sessions of a host, continues or marks a cut turn, and stops running turns at a saved step before a planned exit.
 *
 * It watches the real `AgentSession`, not the host's stand-in for a seat: an interface can prompt the session directly,
 * and an unloaded seat has no session at all.
 *
 * ponytail: no fsync. A record survives the death of the process, and a clean reboot. After a power loss the last seconds
 * can be missing, as in the transcript itself.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "./agent-session.ts";
import { ensurePrivateDirectory } from "./seat-scratch.ts";
import type { SessionEntry } from "./session-manager.ts";

/** `customType` of the messages that tell a seat about a stop of its host. */
export const HOST_RECOVERY_MESSAGE = "turn-recovery";
/** A turn that was continued after a crash is not continued again when the host crashes within this time: it may be the cause. */
const REPEAT_WINDOW_MS = 10 * 60_000;

export interface TurnRecord {
	readonly sessionId: string;
	/** The last entry before the turn; null when there was none. Later entries belong to the turn. */
	readonly after: string | null;
	/** Messages the person sent for this turn, in order. They reach the transcript only after the pre-send steps. */
	readonly inputs: readonly string[];
	/** When a host last continued this turn after an unplanned stop (Unix ms). */
	readonly continuedAt?: number;
	/** The host stopped on purpose (new release, reboot), so the turn is not suspected of having killed it. */
	readonly planned?: boolean;
	/** The turn waits for its model lane to reopen. Its transcript ends with an error, but it is not over. */
	readonly waiting?: boolean;
}

export class TurnJournal {
	private readonly dir: string;

	/** `dir` is created with mode 0700 when it is missing; its parent must exist. */
	constructor(dir: string) {
		this.dir = ensurePrivateDirectory(dir);
	}

	private file(clientId: string): string {
		return join(this.dir, `${clientId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
	}

	read(clientId: string): TurnRecord | undefined {
		let text: string;
		try {
			text = readFileSync(this.file(clientId), "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return JSON.parse(text) as TurnRecord;
	}

	/** Replaces the record in one step: a reader never sees half of it. */
	write(clientId: string, record: TurnRecord): void {
		const file = this.file(clientId);
		writeFileSync(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
		renameSync(`${file}.tmp`, file);
	}

	remove(clientId: string): void {
		rmSync(this.file(clientId), { force: true });
	}
}

/** What is left to do for a turn that a host did not finish. */
export interface CutTurn {
	/** The model or a tool had already worked on it, or a message of it is in the transcript. */
	readonly started: boolean;
	/** Names of the tools whose calls have no saved result. They may have finished, failed, or still be running. */
	readonly openCalls: readonly string[];
	/** Messages that never reached the transcript. */
	readonly unsent: readonly string[];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part: { type?: string; text?: string }) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * Compare a record with the transcript. Undefined: the turn ended, here or in another Pi that continued the session, and
 * nothing is left to do.
 */
export function findCutTurn(branch: readonly SessionEntry[], record: TurnRecord): CutTurn | undefined {
	const start = record.after === null ? 0 : branch.findIndex((entry) => entry.id === record.after) + 1;
	const entries = branch.slice(start);
	// A failed attempt that a retry replaced is still in the file, but a context edit hides it.
	const omitted = new Set(
		entries.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [])),
	);
	const users: string[] = [];
	const calls = new Map<string, string>();
	let ended = false;
	let started = false;
	for (const entry of entries) {
		if (omitted.has(entry.id)) continue;
		if (entry.type === "custom_message") started = true;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") {
			users.push(textOf(message.content));
			ended = false;
			started = true;
		} else if (message.role === "toolResult") {
			calls.delete(message.toolCallId);
			ended = false;
			started = true;
		} else if (message.role === "assistant") {
			calls.clear();
			for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part.name);
			ended = message.stopReason !== "toolUse" && !(record.waiting && message.stopReason === "error");
			started = true;
		}
	}
	// A hook can rewrite a message before it is saved, so equal counts also mean that every message arrived.
	const unsent =
		users.length >= record.inputs.length
			? []
			: record.inputs.filter((input) => !users.some((user) => user.includes(input.trim())));
	if (ended && unsent.length === 0) return undefined;
	return { started: started && !ended, openCalls: ended ? [] : [...calls.values()], unsent };
}

/** What the seat, and the model, read about the stop. */
function recoveryNote(cut: CutTurn, continued: boolean): string {
	const names = cut.openCalls.join(", ");
	const calls = names
		? ` These tool calls have no saved result: ${names}. They may have finished, failed, or still be running. Check their effects before you run them again.`
		: "";
	// A message that is given up must stay readable: the pane has cleared it from the editor.
	const unsent =
		cut.unsent.length > 0 ? ` Not sent: ${cut.unsent.map((text) => JSON.stringify(text)).join(", ")}.` : "";
	if (!continued)
		return `Pi stopped again soon after it had continued this turn. It did not continue the turn a second time, because the turn may be the cause. Send a message to go on.${calls}${unsent}`;
	if (cut.started)
		return `Pi stopped while this turn was running. It is back and continues from the last saved step.${calls}`;
	return `Pi stopped before it could start this turn.${unsent ? " It is back and sends your message now." : " Nothing of it was saved."}`;
}

interface KeptSeat {
	readonly clientId: string;
	readonly session: AgentSession;
	/** The session's own `prompt`, without the recording. */
	readonly prompt: AgentSession["prompt"];
	readonly unsubscribe: () => void;
	turn?: TurnRecord;
	/** A cut turn is being continued; its record stays until that is done. */
	recovering: boolean;
	/** The host is exiting: the record now belongs to the next host. */
	stopped: boolean;
	/** Set while the turn waits after a saved step; ends the run. */
	release?: (reason: Error) => void;
}

export class TurnKeeper {
	private readonly journal: TurnJournal;
	private readonly onError: (clientId: string, error: unknown) => void;
	/** Weak: a session holds its own seat, and a session that the host unloads must leave the memory. */
	private readonly seats = new Map<string, WeakRef<KeptSeat>>();
	private draining = false;

	constructor(journal: TurnJournal, onError: (clientId: string, error: unknown) => void = () => {}) {
		this.journal = journal;
		this.onError = onError;
	}

	/** The seat has a turn to continue or to mark, so its session must be loaded now, not on the next input. */
	owes(clientId: string): boolean {
		return this.journal.read(clientId) !== undefined;
	}

	/**
	 * Watch a session that was just loaded for this seat. Call the returned function once, when the session's extensions
	 * run: it continues a turn that an earlier host left, and resolves when that is done.
	 */
	keep(clientId: string, session: AgentSession): () => Promise<void> {
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "agent_start") this.record(seat);
			else if (event.type === "agent_settled") this.end(seat);
			else if (event.type === "lane_wait") this.wait(seat, true);
			else if (event.type === "lane_wait_end") this.wait(seat, undefined);
		});
		const prompt = session.prompt.bind(session);
		// Read before anything can start here: a record that appears later is this session's own running turn.
		const left = this.journal.read(clientId);
		const seat: KeptSeat = {
			clientId,
			session,
			prompt,
			unsubscribe,
			turn: left,
			recovering: left !== undefined,
			stopped: false,
		};
		this.seats.set(clientId, new WeakRef(seat));
		// Every way to send a message ends here: the interface, an attachment and the extensions call `session.prompt`.
		session.prompt = (text, options) => this.send(seat, text, options);
		// The agent loop awaits this after the session saved the step, so a held turn has lost nothing.
		session.agent.subscribe(async (event) => {
			if (!this.draining || event.type !== "turn_end") return;
			if (event.message.role !== "assistant" || event.message.stopReason !== "toolUse") return;
			// A tool can finish in response to disposal, after drain already released every waiting step.
			if (seat.stopped) throw new Error("Pi is stopping");
			await new Promise<never>((_resolve, reject) => {
				seat.release = reject;
			});
		});
		return async () => {
			if (!left) return;
			try {
				await this.recover(seat, left);
			} finally {
				seat.recovering = false;
				this.end(seat);
			}
		};
	}

	/** Runs a journal step. A seat works without its record, so a failure is reported and not thrown. */
	private save(seat: KeptSeat, turn: TurnRecord | undefined): void {
		seat.turn = turn;
		try {
			if (turn) this.journal.write(seat.clientId, turn);
			else this.journal.remove(seat.clientId);
		} catch (error) {
			this.onError(seat.clientId, error);
		}
	}

	/** Notes that a turn runs, or that `input` belongs to it. */
	private record(seat: KeptSeat, input?: string): void {
		if (seat.stopped || (seat.turn && input === undefined)) return;
		const turn = seat.turn ?? {
			sessionId: seat.session.sessionId,
			after: seat.session.sessionManager.getLeafId(),
			inputs: [],
		};
		this.save(seat, {
			...turn,
			inputs: input === undefined ? turn.inputs : [...turn.inputs, input],
			planned: this.draining || undefined,
		});
	}

	private wait(seat: KeptSeat, waiting: true | undefined): void {
		if (seat.turn && seat.turn.waiting !== waiting) this.save(seat, { ...seat.turn, waiting });
	}

	/** The turn is over. A turn that `drain` stopped is not: its prompt also settles, but its record is for the next host. */
	private end(seat: KeptSeat): void {
		if (seat.turn && !seat.recovering && !seat.stopped) this.save(seat, undefined);
	}

	/** Sends a message. It is recorded first: a host that dies before the message is saved leaves it to the next one. */
	private async send(seat: KeptSeat, ...[text, options]: Parameters<AgentSession["prompt"]>): Promise<void> {
		// A command runs at once and is not a message; running it again could repeat its effect.
		if (text.startsWith("/")) return seat.prompt(text, options);
		this.record(seat, text);
		// The next host sends it.
		if (this.draining) return new Promise(() => {});
		try {
			await seat.prompt(text, options);
		} catch (error) {
			// The person sees the refusal, so the text must not be sent again later.
			if (seat.turn && !seat.stopped)
				this.save(seat, { ...seat.turn, inputs: seat.turn.inputs.filter((input) => input !== text) });
			throw error;
		} finally {
			if (seat.session.isIdle) this.end(seat);
		}
	}

	private async recover(seat: KeptSeat, record: TurnRecord): Promise<void> {
		const { session } = seat;
		const branch = session.sessionManager.getBranch();
		// A new seat has no file until its first message is saved, so it comes back with another session id and no messages.
		const same = record.sessionId === session.sessionId || !branch.some((entry) => entry.type === "message");
		const cut = same ? findCutTurn(branch, record) : undefined;
		if (!cut) return;
		const tell = (continued: boolean, triggerTurn: boolean) =>
			session.sendCustomMessage(
				{ customType: HOST_RECOVERY_MESSAGE, content: recoveryNote(cut, continued), display: true },
				{ triggerTurn },
			);
		const now = Date.now();
		if (!record.planned && record.continuedAt !== undefined && now - record.continuedAt < REPEAT_WINDOW_MS)
			return tell(false, false);
		// Written before the turn runs again: if it kills this host too, the next one can tell.
		this.save(seat, {
			...record,
			planned: undefined,
			waiting: undefined,
			continuedAt: record.planned ? record.continuedAt : now,
		});
		await tell(true, cut.started);
		// They are in the record already.
		for (const text of cut.unsent) await seat.prompt(text);
	}

	/**
	 * Prepare the exit of the host without losing a turn. Every running turn ends, or stops after its current step with the
	 * results saved. A step that needs longer than `ms` is cut. The next host continues both, and sends the messages that
	 * arrive meanwhile. Sessions that were stopped are disposed when this resolves.
	 */
	async drain(ms: number, waitingForReply?: () => boolean): Promise<void> {
		this.draining = true;
		const seats = [...this.seats.values()].flatMap((seat) => seat.deref() ?? []);
		for (const seat of seats) if (seat.turn) this.save(seat, { ...seat.turn, planned: true });
		// A lane can stay closed for an hour, and the next host waits for it just as well.
		const busy = () => seats.filter((seat) => !seat.release && !seat.turn?.waiting && !seat.session.isIdle);
		const deadline = Date.now() + ms;
		while ((waitingForReply?.() || busy().length > 0) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		for (const seat of seats) {
			if (!seat.release && seat.session.isIdle) continue;
			seat.stopped = true;
			seat.unsubscribe();
			// Disposal ends the tools and saves nothing more, so the transcript stops at the last saved step.
			seat.session.dispose();
			seat.release?.(new Error("Pi is stopping"));
		}
	}
}
