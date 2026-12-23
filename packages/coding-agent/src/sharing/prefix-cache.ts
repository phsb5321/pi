// Prefix cache, contract P1: the core.
//
// A harness that sends a list of messages to a model serializes the whole list and counts its tokens on every
// turn, although all but the last few messages are those of the turn before. This module keeps the serialized
// bytes and the token estimate of every message prefix that some open session still uses, once per cache, and a
// turn serializes, hashes and estimates only the messages that are not kept yet.
//
// How content is compared. A kept message is held as a "tape": the flat list of what a walk over the message
// reads, in the order of the walk. An array is the tokens ARRAY, its length, then its elements; an object is
// OBJECT, its number of keys, then key and value in the order of Object.keys; a string, a finite number, true,
// false and null are themselves. A tape holds no object of the caller, only primitives.
//   - The bytes of a message are a function of its tape alone (see `render`, and `textOf` for why the engine's
//     JSON.stringify gives the same text), so two messages with equal tapes have equal bytes.
//   - Two messages with different tapes have different bytes: the JSON text of a value tells arrays from
//     objects, gives every element and every key in order, quotes every string so that the string can be read
//     back code unit by code unit, and prints every finite number with digits that read back as that number;
//     0 and -0 print alike and compare alike with ===. The text holds no lone surrogate (they are written as
//     escapes), so its UTF-8 bytes read back as the text.
// So "equal tapes" and "equal bytes" are the same relation on JSON values, and the cache may compare tapes.
//
// Ported from the prompt-engineering export as it is: only the formatting was adapted to this repository.
// Nothing in Pi calls it yet; it is a library for a harness that serializes its own requests.

import { createHash } from "node:crypto";
import { types } from "node:util";

export const SERIALIZER_VERSION = "es-json/1";

const DOMAIN = "prefix-cache/1";
const MAX_DEPTH = 256;
const OPEN_BRACKET = 0x5b;
const COMMA = 0x2c;
const CLOSE_BRACKET = 0x5d;

export type ErrorCode = "not-json" | "bad-option" | "bad-estimate" | "closed";

export class PrefixCacheError extends Error {
	code: ErrorCode;

	constructor(code: ErrorCode, message: string) {
		super(message);
		this.name = "PrefixCacheError";
		this.code = code;
	}
}

export interface Estimator {
	readonly id: string;
	estimate(bytes: Uint8Array, message: unknown): number;
}

export interface KeyOptions {
	serializerVersion?: string;
	estimatorId?: string;
}

export interface CacheOptions {
	estimator?: Estimator;
	serializerVersion?: string;
}

export interface Rebuild {
	bytes: Uint8Array;
	tokens: number;
	key: string;
}

export interface Turn {
	chunks: Uint8Array[];
	byteLength: number;
	tokens: number;
	key: string;
	messages: number;
	reused: number;
	serialized: number;
}

export interface Lookup {
	messages: number;
	byteLength: number;
	tokens: number;
}

export interface Stats {
	sessions: number;
	generations: number;
	retainedBytes: number;
	stringUnits: number;
	created: number;
	released: number;
	turns: number;
	errors: number;
	serializedMessages: number;
	reusedMessages: number;
	serializedBytes: number;
	reusedBytes: number;
}

export interface Session {
	readonly closed: boolean;
	turn(messages: readonly unknown[]): Turn;
	close(): void;
}

export const DEFAULT_ESTIMATOR: Estimator = Object.freeze({
	id: "utf8-bytes-div-4/1",
	estimate(bytes: Uint8Array): number {
		return Math.ceil(bytes.byteLength / 4);
	},
});

// ---------------------------------------------------------------------------------------------------------
// JSON values
// ---------------------------------------------------------------------------------------------------------

const ARRAY: unique symbol = Symbol("array");
const OBJECT: unique symbol = Symbol("object");

type Token = string | number | boolean | null | typeof ARRAY | typeof OBJECT;

// JSON.isRawJSON of engines that have JSON.rawJSON; such an object is written by JSON.stringify as its raw text.
const isRawJson = (JSON as { isRawJSON?: (value: unknown) => boolean }).isRawJSON;

function notJson(what: string): PrefixCacheError {
	return new PrefixCacheError("not-json", `not a JSON value: ${what}`);
}

// One walk over one value. It checks that the value is a JSON value, adds up the lengths of its strings, writes
// the tape when one is given, and notes whether the engine's JSON.stringify would read the value otherwise than
// this walk does (`hooked`).
class Reader {
	tape: Token[] | null;
	units = 0;
	hooked = false;

	constructor(tape: Token[] | null) {
		this.tape = tape;
	}

	read(value: unknown, depth: number): void {
		if (depth > MAX_DEPTH) throw notJson(`a value inside more than ${MAX_DEPTH} arrays and objects`);
		const tape = this.tape;
		switch (typeof value) {
			case "string":
				this.units += value.length;
				if (tape !== null) tape.push(value);
				return;
			case "boolean":
				if (tape !== null) tape.push(value);
				return;
			case "number":
				if (!Number.isFinite(value)) throw notJson("a number that is not finite");
				if (tape !== null) tape.push(value);
				return;
			case "object":
				break;
			default:
				throw notJson(`a value of type ${typeof value}`);
		}
		if (value === null) {
			if (tape !== null) tape.push(null);
			return;
		}
		if (Array.isArray(value)) {
			if (Object.getPrototypeOf(value) !== Array.prototype) {
				throw notJson("an array whose prototype is not Array.prototype");
			}
			if (typeof (value as { toJSON?: unknown }).toJSON === "function") this.hooked = true;
			const length = value.length;
			if (tape !== null) tape.push(ARRAY, length);
			for (let index = 0; index < length; index++) this.read(value[index], depth + 1);
			return;
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) {
			throw notJson("an object whose prototype is neither Object.prototype nor null");
		}
		if (
			typeof (value as { toJSON?: unknown }).toJSON === "function" ||
			types.isBoxedPrimitive(value) ||
			isRawJson?.(value)
		) {
			this.hooked = true;
		}
		const keys = Object.keys(value);
		const length = keys.length;
		if (tape !== null) tape.push(OBJECT, length);
		for (let index = 0; index < length; index++) {
			const key = keys[index];
			this.units += key.length;
			if (tape !== null) tape.push(key);
			this.read((value as Record<string, unknown>)[key], depth + 1);
		}
	}
}

// Tells whether a plain object can inherit an enumerable property: whether somebody gave Object.prototype one.
function plainObjectsInherit(): boolean {
	for (const _ in Object.prototype) return true;
	return false;
}

// Compares the value with the part of the tape that starts at `at`. Answers the position after that part when
// the value is a JSON value with exactly that content, and -1 otherwise. It reads the value once and builds
// nothing. A value that is no JSON value never matches: every token is a JSON primitive or a private marker,
// and the prototypes are checked here as the reader checks them.
// The keys of an object are walked with `for in`, which builds no list of keys. For an object whose prototype
// is Object.prototype or null it gives the keys of Object.keys in the same order, and after them the
// enumerable properties the object inherits. There are none unless Object.prototype was given one; `inherits`
// tells that, and then the walk ends at the first key that is not the object's own.
function same(tape: readonly Token[], at: number, value: unknown, inherits: boolean): number {
	const token = tape[at];
	if (typeof value !== "object" || value === null) return token === value ? at + 1 : -1;
	if (Array.isArray(value)) {
		if (token !== ARRAY) return -1;
		const length = value.length;
		if (tape[at + 1] !== length) return -1;
		if (Object.getPrototypeOf(value) !== Array.prototype) return -1;
		let next = at + 2;
		for (let index = 0; index < length; index++) {
			next = same(tape, next, value[index], inherits);
			if (next < 0) return -1;
		}
		return next;
	}
	if (token !== OBJECT) return -1;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return -1;
	const length = tape[at + 1] as number;
	let next = at + 2;
	let seen = 0;
	for (const key in value) {
		if (inherits && !Object.hasOwn(value, key)) break;
		if (tape[next] !== key) return -1;
		next = same(tape, next + 1, (value as Record<string, unknown>)[key], inherits);
		if (next < 0) return -1;
		seen += 1;
	}
	return seen === length ? next : -1;
}

// The JSON text of a tape. JSON.stringify is called on primitives only, where it has nothing to look up.
function render(tape: readonly Token[]): string {
	let at = 0;
	const value = (): string => {
		const token = tape[at++];
		if (token === ARRAY) {
			const length = tape[at++] as number;
			let text = "[";
			for (let index = 0; index < length; index++) text += (index === 0 ? "" : ",") + value();
			return `${text}]`;
		}
		if (token === OBJECT) {
			const length = tape[at++] as number;
			let text = "{";
			for (let index = 0; index < length; index++) {
				text += `${index === 0 ? "" : ","}${JSON.stringify(tape[at++])}:${value()}`;
			}
			return `${text}}`;
		}
		return JSON.stringify(token);
	};
	return value();
}

// Checks the value with the reader and answers its JSON text. The text is the one that `render` gives for the
// tape of the value. The engine's JSON.stringify gives that same text, faster, unless it reads the value
// otherwise than the reader: it calls a callable `toJSON` of an array or an object wherever it finds one, it
// unwraps a boxed number, string or boolean, and it writes an object made by JSON.rawJSON as its raw text. The
// definition of a JSON value reads such a value by its elements or keys alone (a callable `toJSON` can sit only
// where the definition ignores it; a box or a raw JSON object with the prototype of plain objects is a plain
// object), so such a value is rendered from its tape.
function textOf(value: unknown, reader: Reader): string {
	reader.read(value, 0);
	if (!reader.hooked) {
		const text: unknown = JSON.stringify(value);
		if (typeof text !== "string") throw notJson("a value that changed while it was read");
		return text;
	}
	if (reader.tape !== null) return render(reader.tape);
	const again = new Reader([]);
	again.read(value, 0);
	return render(again.tape as Token[]);
}

// The UTF-8 bytes of a text in a buffer of its own, after `room` free bytes.
function encode(text: string, room: number): Buffer {
	const length = Buffer.byteLength(text, "utf8");
	const bytes = Buffer.allocUnsafeSlow(room + length);
	bytes.write(text, room, length, "utf8");
	return bytes;
}

export function assertJson(value: unknown): void {
	new Reader(null).read(value, 0);
}

export function serializeMessage(message: unknown): Uint8Array {
	return encode(textOf(message, new Reader(null)), 0);
}

// ---------------------------------------------------------------------------------------------------------
// Options, estimates, keys
// ---------------------------------------------------------------------------------------------------------

function checkId(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
		throw new PrefixCacheError("bad-option", `${name} must be a string that is not empty and holds no U+0000`);
	}
	return value;
}

function checkEstimator(value: unknown): Estimator {
	if ((typeof value !== "object" && typeof value !== "function") || value === null) {
		throw new PrefixCacheError("bad-option", "an estimator must be an object { id, estimate }");
	}
	const estimator = value as Estimator;
	if (typeof estimator.estimate !== "function") {
		throw new PrefixCacheError("bad-option", "the estimate of an estimator must be a function");
	}
	checkId(estimator.id, "the id of an estimator");
	return estimator;
}

function checkBag(value: unknown, name: string): Record<string, unknown> {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object") throw new PrefixCacheError("bad-option", `${name} must be an object`);
	return value as Record<string, unknown>;
}

function checkBytes(value: unknown, name: string): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new PrefixCacheError("bad-option", `${name} must be a Uint8Array`);
	return value;
}

function checkList(value: unknown): readonly unknown[] {
	if (!Array.isArray(value)) throw new PrefixCacheError("bad-option", "messages must be an array");
	return value;
}

function estimateOf(estimator: Estimator, bytes: Uint8Array, message: unknown): number {
	const tokens: unknown = estimator.estimate(bytes, message);
	if (!Number.isSafeInteger(tokens) || (tokens as number) < 0) {
		throw new PrefixCacheError("bad-estimate", "an estimate must be an integer from 0 to Number.MAX_SAFE_INTEGER");
	}
	return tokens as number;
}

export function toHex(bytes: Uint8Array): string {
	const view = checkBytes(bytes, "bytes");
	return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("hex");
}

export function rootKey(serializerVersion?: string, estimatorId?: string): Uint8Array {
	const version =
		serializerVersion === undefined ? SERIALIZER_VERSION : checkId(serializerVersion, "serializerVersion");
	const id = estimatorId === undefined ? DEFAULT_ESTIMATOR.id : checkId(estimatorId, "estimatorId");
	return createHash("sha256").update(`${DOMAIN}\u0000${version}\u0000${id}\u0000`, "utf8").digest();
}

export function nextKey(parentKey: Uint8Array, messageBytes: Uint8Array): Uint8Array {
	return createHash("sha256")
		.update(checkBytes(parentKey, "parentKey"))
		.update(checkBytes(messageBytes, "messageBytes"))
		.digest();
}

export function prefixKey(messages: readonly unknown[], options?: KeyOptions): string {
	const bag = checkBag(options, "options");
	let key = rootKey(bag.serializerVersion as string | undefined, bag.estimatorId as string | undefined);
	const list = checkList(messages);
	const count = list.length;
	for (let index = 0; index < count; index++) key = nextKey(key, serializeMessage(list[index]));
	return toHex(key);
}

export function concat(chunks: readonly Uint8Array[]): Uint8Array {
	if (!Array.isArray(chunks)) throw new PrefixCacheError("bad-option", "chunks must be an array of byte arrays");
	let total = 0;
	for (let index = 0; index < chunks.length; index++) total += checkBytes(chunks[index], "a chunk").byteLength;
	const bytes = Buffer.allocUnsafeSlow(total);
	let at = 0;
	for (let index = 0; index < chunks.length; index++) {
		bytes.set(chunks[index], at);
		at += chunks[index].byteLength;
	}
	return bytes;
}

// ---------------------------------------------------------------------------------------------------------
// Full rebuild: the yardstick. It shares no state with any cache.
// ---------------------------------------------------------------------------------------------------------

export function fullRebuild(messages: readonly unknown[], estimator?: Estimator, serializerVersion?: string): Rebuild {
	const counter = estimator === undefined ? DEFAULT_ESTIMATOR : checkEstimator(estimator);
	let key = rootKey(serializerVersion, counter.id);
	const list = checkList(messages);
	const count = list.length;
	const parts: Uint8Array[] = [];
	let tokens = 0;
	for (let index = 0; index < count; index++) {
		const message = list[index];
		const part = serializeMessage(message);
		key = nextKey(key, part);
		tokens += estimateOf(counter, part, message);
		parts.push(Uint8Array.of(index === 0 ? OPEN_BRACKET : COMMA), part);
	}
	parts.push(count === 0 ? Uint8Array.of(OPEN_BRACKET, CLOSE_BRACKET) : Uint8Array.of(CLOSE_BRACKET));
	return { bytes: concat(parts), tokens, key: toHex(key) };
}

// ---------------------------------------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------------------------------------

// One live list of at least one message. A generation is live while a session holds it (`holders`) or it has a
// child (`first`). The root stands for the empty list; the cache itself holds it, so it is never released.
class Generation {
	parent: Generation | null; // the list without its last message; null for the root only
	first: Generation | null = null; // the first of the live lists that are one message longer
	next: Generation | null = null; // the other lists with the same parent
	previous: Generation | null = null;
	holders = 0; // open sessions whose current list is this one
	chunk: Buffer; // "[" or "," and the bytes of the last message
	key: string; // the key of the list, in hex
	tape: readonly Token[]; // the content of the last message
	units: number; // the lengths of the strings of the last message
	count: number; // the messages of the list
	bytes: number; // the lengths of the chunks of the list
	tokens: number; // the estimate of the list

	constructor(
		parent: Generation | null,
		chunk: Buffer,
		key: string,
		tape: readonly Token[],
		units: number,
		tokens: number,
	) {
		this.parent = parent;
		this.chunk = chunk;
		this.key = key;
		this.tape = tape;
		this.units = units;
		this.count = parent === null ? 0 : parent.count + 1;
		this.bytes = parent === null ? 0 : parent.bytes + chunk.byteLength;
		this.tokens = tokens;
	}
}

interface Seat {
	at: Generation; // the current list
	closed: boolean;
}

class Core {
	estimator: Estimator;
	root: Generation;
	byKey = new Map<string, Generation>();
	sessions = 0;
	retainedBytes = 0;
	stringUnits = 0;
	created = 0;
	released = 0;
	turns = 0;
	errors = 0;
	serializedMessages = 0;
	reusedMessages = 0;
	serializedBytes = 0;
	reusedBytes = 0;

	constructor(estimator: Estimator, serializerVersion: string) {
		this.estimator = estimator;
		this.root = new Generation(null, Buffer.alloc(0), toHex(rootKey(serializerVersion, estimator.id)), [], 0, 0);
		this.root.holders = 1;
	}

	open(): Seat {
		this.sessions += 1;
		this.root.holders += 1;
		return { at: this.root, closed: false };
	}

	close(seat: Seat): void {
		if (seat.closed) return;
		seat.closed = true;
		this.sessions -= 1;
		const last = seat.at;
		seat.at = this.root;
		last.holders -= 1;
		this.release(last);
	}

	turn(seat: Seat, messages: unknown): Turn {
		try {
			return this.advance(seat, messages);
		} catch (error) {
			this.errors += 1;
			throw error;
		}
	}

	// Until the last message is read, checked, serialized, hashed and estimated, nothing of the cache is changed:
	// the new generations hang on their parents but no parent, no map and no number knows them. After that
	// nothing can throw.
	advance(seat: Seat, messages: unknown): Turn {
		if (seat.closed) throw new PrefixCacheError("closed", "the session is closed");
		const list = checkList(messages);
		const count = list.length;

		const inherits = plainObjectsInherit();
		let tip = this.root;
		let index = 0;
		for (; index < count; index++) {
			const message = list[index];
			let child = tip.first;
			while (child !== null && same(child.tape, 0, message, inherits) < 0) child = child.next;
			if (child === null) break;
			tip = child;
		}
		const reused = index;
		const reusedTip = tip;

		for (; index < count; index++) {
			const message = list[index];
			const reader = new Reader([]);
			const chunk = encode(textOf(message, reader), 1);
			chunk[0] = index === 0 ? OPEN_BRACKET : COMMA;
			const bytes = chunk.subarray(1);
			const key = createHash("sha256").update(tip.key, "hex").update(bytes).digest("hex");
			const tokens = tip.tokens + estimateOf(this.estimator, bytes, message);
			// slice: a tape of exactly its length, without the spare room that grew while it was written
			tip = new Generation(tip, chunk, key, (reader.tape as Token[]).slice(), reader.units, tokens);
		}

		for (let fresh = tip; fresh !== reusedTip; fresh = fresh.parent as Generation) {
			const parent = fresh.parent as Generation;
			fresh.next = parent.first;
			if (parent.first !== null) parent.first.previous = fresh;
			parent.first = fresh;
			this.byKey.set(fresh.key, fresh);
			this.retainedBytes += fresh.chunk.byteLength;
			this.stringUnits += fresh.units;
			this.created += 1;
		}
		tip.holders += 1;
		const last = seat.at;
		seat.at = tip;
		last.holders -= 1;
		this.release(last);

		this.turns += 1;
		this.reusedMessages += reused;
		this.serializedMessages += count - reused;
		this.reusedBytes += reusedTip.bytes;
		this.serializedBytes += tip.bytes - reusedTip.bytes;

		const chunks = new Array<Uint8Array>(count + 1);
		let node = tip;
		for (let at = count - 1; at >= 0; at--) {
			chunks[at] = node.chunk;
			node = node.parent as Generation;
		}
		chunks[count] = count === 0 ? Uint8Array.of(OPEN_BRACKET, CLOSE_BRACKET) : Uint8Array.of(CLOSE_BRACKET);
		return {
			chunks,
			byteLength: count === 0 ? 2 : tip.bytes + 1,
			tokens: tip.tokens,
			key: tip.key,
			messages: count,
			reused,
			serialized: count - reused,
		};
	}

	// Drops the generation and then its parents, as far as nothing holds them.
	release(from: Generation): void {
		let node = from;
		while (node.holders === 0 && node.first === null) {
			const parent = node.parent as Generation;
			if (node.previous === null) parent.first = node.next;
			else node.previous.next = node.next;
			if (node.next !== null) node.next.previous = node.previous;
			this.byKey.delete(node.key);
			this.retainedBytes -= node.chunk.byteLength;
			this.stringUnits -= node.units;
			this.released += 1;
			node = parent;
		}
	}

	lookup(key: string): Lookup | undefined {
		const found = this.byKey.get(key);
		if (found === undefined) return undefined;
		return { messages: found.count, byteLength: found.bytes + 1, tokens: found.tokens };
	}

	stats(): Stats {
		return {
			sessions: this.sessions,
			generations: this.byKey.size,
			retainedBytes: this.retainedBytes,
			stringUnits: this.stringUnits,
			created: this.created,
			released: this.released,
			turns: this.turns,
			errors: this.errors,
			serializedMessages: this.serializedMessages,
			reusedMessages: this.reusedMessages,
			serializedBytes: this.serializedBytes,
			reusedBytes: this.reusedBytes,
		};
	}

	verify(): number {
		let broken = 0;
		for (const node of this.byKey.values()) {
			const parent = node.parent as Generation;
			const key = createHash("sha256").update(parent.key, "hex").update(node.chunk.subarray(1)).digest("hex");
			if (key !== node.key) broken += 1;
		}
		return broken;
	}
}

class Handle implements Session {
	#core: Core;
	#seat: Seat;

	constructor(core: Core) {
		this.#core = core;
		this.#seat = core.open();
	}

	get closed(): boolean {
		return this.#seat.closed;
	}

	turn(messages: readonly unknown[]): Turn {
		return this.#core.turn(this.#seat, messages);
	}

	close(): void {
		this.#core.close(this.#seat);
	}
}

export class PrefixCache {
	#core: Core;

	constructor(options?: CacheOptions) {
		const bag = checkBag(options, "options");
		const estimator = bag.estimator === undefined ? DEFAULT_ESTIMATOR : checkEstimator(bag.estimator);
		const version =
			bag.serializerVersion === undefined ? SERIALIZER_VERSION : checkId(bag.serializerVersion, "serializerVersion");
		this.#core = new Core(estimator, version);
	}

	openSession(): Session {
		return new Handle(this.#core);
	}

	lookup(key: string): Lookup | undefined {
		return this.#core.lookup(key);
	}

	stats(): Stats {
		return this.#core.stats();
	}

	verify(): number {
		return this.#core.verify();
	}
}
