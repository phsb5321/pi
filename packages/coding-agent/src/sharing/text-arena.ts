/**
 * One copy of every long text that the sessions of this process hold.
 *
 * A process that holds many sessions keeps the same texts many times: the tool descriptions, the prompt
 * sections, a file that several sessions read. `internSessionText` gives every long string in a session's
 * messages to one `ContextArena` of the process and puts the arena's copy in its place, so equal texts of
 * different sessions are one string in memory. The strings stay what they were, character for character:
 * only which copy a message points to changes.
 *
 * Each session has a table (`SessionBlocks`) that holds its texts in the arena. The table follows the message
 * list: a message that left the list (a compaction, another branch) lets go of its texts at the next call,
 * and `releaseSessionText` lets go of everything when the session ends. A text is dropped from the arena
 * when its last holder lets go. Nothing is refused and nothing that a session holds is taken from it.
 *
 * On when `PI_SHARED_TEXT_ARENA` is `1`, `true` or `yes`, and where `PI_SHARED_HOST_PACKAGE` is set (the
 * environment of a shared host) unless `PI_SHARED_TEXT_ARENA` is `0`, `false` or `no`. Importing this file
 * does nothing.
 */
import { ContextArena, SessionBlocks } from "./context-arena.ts";

/** What a session gives for sharing; both members are changed in place. */
export interface SessionTextState {
	systemPrompt?: string;
	messages?: unknown[];
}

export interface TextArenaStats {
	/** Sessions that hold texts in the arena. */
	sessions: number;
	/** Different texts in the arena: each is kept once. */
	entries: number;
	/** Holds on those texts, by all sessions together. */
	references: number;
	/** Holds that found their text in the arena already: `references - entries`. */
	hits: number;
	/** UTF-8 bytes of the texts kept once, and of the texts as the sessions hold them. */
	bytes: number;
	referencedBytes: number;
}

/**
 * Replaces every long string in `state.systemPrompt` and inside `state.messages` by the arena's copy of the
 * same text. A string is replaced where it is the value of a property or an element of an array, in plain
 * objects and arrays at any depth; keys are never touched, and a property that cannot be written is left
 * alone. Does nothing when the arena is off.
 */
export function internSessionText(sessionId: string, state: SessionTextState): void {
	const flag = process.env.PI_SHARED_TEXT_ARENA?.toLowerCase();
	const on = flag === "1" || flag === "true" || flag === "yes";
	const off = flag === "0" || flag === "false" || flag === "no";
	if (!on && (off || !process.env.PI_SHARED_HOST_PACKAGE)) return;

	let session = sessions.get(sessionId);
	if (session === undefined) {
		arena ??= new ContextArena();
		session = { blocks: new SessionBlocks(arena), messages: new Map(), next: 0 };
		sessions.set(sessionId, session);
	}
	if (state.systemPrompt !== undefined) state.systemPrompt = internPrompt(session.blocks, state.systemPrompt);
	if (state.messages !== undefined) internMessages(session, state.messages);
}

/** Lets go of every text the session holds in the arena. Does nothing for a session that holds none. */
export function releaseSessionText(sessionId: string): void {
	const session = sessions.get(sessionId);
	if (session === undefined) return;
	sessions.delete(sessionId);
	session.blocks.dispose();
}

/** What the arena holds now. */
export function textArenaStats(): TextArenaStats {
	const stats = arena?.stats();
	const entries = stats?.blocks ?? 0;
	const references = stats?.references ?? 0;
	return {
		sessions: sessions.size,
		entries,
		references,
		hits: references - entries,
		bytes: stats?.bytes ?? 0,
		referencedBytes: stats?.referencedBytes ?? 0,
	};
}

/** A string is shared from this many UTF-8 bytes on. Ids, names and short answers are below it. */
const MIN_BYTES = 512;

/** The name of the system prompt in a session's table. The texts of messages have numbers as names. */
const SYSTEM_PROMPT = "system-prompt";

/** For a message without a long text: one list for all of them. */
const NO_TEXTS: readonly number[] = [];

interface SessionText {
	blocks: SessionBlocks;
	/** The messages whose texts are in `blocks`, each with the numbers that name its texts there. */
	messages: Map<object, readonly number[]>;
	/** The number that names the next text. */
	next: number;
}

/** Made at the first use: a process that never turns the arena on has none. */
let arena: ContextArena | undefined;

const sessions = new Map<string, SessionText>();

function internPrompt(blocks: SessionBlocks, text: string): string {
	if (!isLong(text)) {
		blocks.delete(SYSTEM_PROMPT);
		return text;
	}
	// The prompt of the request before, most of the time: the same text is not hashed again.
	const held = blocks.get(SYSTEM_PROMPT);
	if (held === text) return held;
	blocks.set(SYSTEM_PROMPT, text);
	return blocks.get(SYSTEM_PROMPT) ?? text;
}

/**
 * Interns the messages that are new in the list and lets go of the texts of those that left it. A message is
 * walked once, when it is first seen: a request costs a look at every message, not a hash of every text.
 */
function internMessages(session: SessionText, messages: unknown[]): void {
	let listed = 0;
	for (const message of messages) {
		if (typeof message !== "object" || message === null) continue;
		listed++;
		if (!session.messages.has(message)) session.messages.set(message, internTree(session, message));
	}
	// Every message of the list is in the table now, so a table of another size holds messages that left the list.
	// (A list that names one message twice can hide one that left, until a later call sees the sizes differ.)
	// The new ones were interned first: a text that only moved to another message keeps its block.
	if (session.messages.size === listed) return;
	const live = new Set(messages);
	for (const [message, names] of session.messages) {
		if (live.has(message)) continue;
		for (const name of names) session.blocks.delete(name.toString(36));
		session.messages.delete(message);
	}
}

/** Replaces the long strings in one message and returns the numbers that name them in the session's table. */
function internTree(session: SessionText, root: object): readonly number[] {
	let names: number[] | undefined;
	// A message can hold one object twice, or hold itself: every object is walked once.
	const walked = new Set<object>([root]);
	const pending: object[] = [root];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		// The elements of an array are its keys as well.
		for (const key of Object.keys(node)) {
			const value: unknown = (node as Record<string, unknown>)[key];
			if (typeof value === "string") {
				if (!isLong(value) || Object.getOwnPropertyDescriptor(node, key)?.writable !== true) continue;
				const name = session.next++;
				session.blocks.set(name.toString(36), value);
				(node as Record<string, unknown>)[key] = session.blocks.get(name.toString(36)) ?? value;
				names ??= [];
				names.push(name);
			} else if (typeof value === "object" && value !== null && !walked.has(value) && isPlain(value)) {
				walked.add(value);
				pending.push(value);
			}
		}
	}
	return names ?? NO_TEXTS;
}

/** Arrays and objects that hold plain data. A `Map`, a `Date`, a buffer or a class instance is not walked. */
function isPlain(value: object): boolean {
	if (Array.isArray(value)) return true;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Whether the text has `MIN_BYTES` bytes or more in UTF-8: a code unit is one to three bytes. */
function isLong(text: string): boolean {
	if (text.length >= MIN_BYTES) return true;
	if (text.length * 3 < MIN_BYTES) return false;
	return Buffer.byteLength(text, "utf8") >= MIN_BYTES;
}
