/**
 * context-arena: one copy of every text block that many sessions of one host hold.
 *
 * A host that holds N sessions in one process keeps, for each session, the text blocks of its
 * context. Many of those blocks are the same text in many sessions. `ContextArena` keeps one
 * copy of every text and counts who holds it; `SessionBlocks` is the small table of one session,
 * which holds a handle where a private copy would be. For large texts the arena can keep that
 * one copy on a store and only a reference in memory; `DiskStore` is such a store, one copy on
 * disk that every process of the machine shares. The saving comes from sharing only: no text is
 * refused, no text that somebody holds is dropped, and nothing is limited, locked or ended.
 *
 * The file has two parts:
 *   1. the core: `sha256Hex`, `estimateStringBytes`, `estimateMapBytes`, `ContextArena`.
 *      It does no I/O, reads no clock and uses no randomness; a store that the host gives it
 *      does the I/O;
 *   2. the host glue: `SessionBlocks`, one table per session over one arena, and `DiskStore`
 *      with `removeStoreOwner`, the copy on disk.
 *
 * What the arena adds to a text (see `stats().heapBytes`): for every block one object of four
 * fields (56 bytes), its handle (80 bytes for a SHA-256 key) and one slot of the table (28 bytes
 * for each slot of a capacity that is a power of two). A lazy block is that reference and no
 * text. What a session adds to a shared text: one slot of its table and its name; the value in
 * the slot is the handle string of the arena itself.
 *
 * Outside the heap the file holds one buffer of 64 KiB for all arenas and stores of the process:
 * new texts are copied through it and the copy on disk is read into it. It is made at the first
 * use and wiped after every use.
 *
 * Ported from the context-engineering export as it is: only the formatting was adapted to this
 * repository. `text-arena.ts` is the part of Pi that uses it.
 */
import { hash as digest, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// 1. Core
// ---------------------------------------------------------------------------

export type Handle = string;

/** Where the arena keeps the text of a lazy block: under its content key, `sha256Hex(text)`. */
export interface BlockStore {
	put(key: string, text: string): void;
	get(key: string): string;
	drop(key: string): void;
}

export interface ArenaOptions {
	hash?: (text: string) => string;
	store?: BlockStore;
	lazyFrom?: number;
}

export interface ArenaStats {
	blocks: number;
	references: number;
	bytes: number;
	referencedBytes: number;
	collisions: number;
	heapBytes: number;
	lazyBlocks: number;
	lazyBytes: number;
}

/** The stored copy of a lazy block cannot be read, or is not the text that was interned. */
export class CorruptBlockError extends Error {
	constructor(message?: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "CorruptBlockError";
	}
}

/** SHA-256 of the UTF-8 encoding of the text, as 64 lower-case hexadecimal digits. */
export function sha256Hex(text: string): string {
	if (typeof text !== "string") throw new TypeError("text must be a string");
	// One call for the whole text: a string is hashed as its UTF-8 encoding.
	return digest("sha256", text, "hex");
}

// --- 1.4 The estimate --------------------------------------------------------

/** A code unit above 0xFF: the engine then stores the whole string with two bytes per character. */
const WIDE = /[^\u0000-\u00ff]/;
/** Matches the empty string: the engine remembers the last string that a pattern matched, and this one is empty. */
const NOTHING = /(?:)/;
const align8 = (x: number): number => Math.ceil(x / 8) * 8;

/** Whether the text holds a code unit above 0xFF. The engine is left with no reference to the text. */
function isWide(text: string): boolean {
	if (!WIDE.test(text)) return false;
	NOTHING.test("");
	return true;
}

/** The size of a string in the heap: 16 bytes and its characters, one or two bytes each, rounded up to 8. */
export function estimateStringBytes(text: string): number {
	if (typeof text !== "string") throw new TypeError("text must be a string");
	const n = text.length;
	if (n === 0) return 0;
	// The engine shares the strings of one character up to 0xFF.
	if (n === 1) return text.charCodeAt(0) <= 0xff ? 0 : 24;
	return 16 + align8(isWide(text) ? 2 * n : n);
}

/** The size of a `Map` that was filled with that many entries and had none deleted, without keys and values. */
export function estimateMapBytes(entries: number): number {
	if (typeof entries !== "number") throw new TypeError("entries must be a number");
	if (!Number.isInteger(entries) || entries < 0) throw new RangeError("entries must be a whole number, 0 or more");
	let capacity = 4;
	while (capacity < entries) capacity *= 2;
	return 72 + capacity * 28;
}

/** `estimateStringBytes` of a text whose bytes are known: a text with as many bytes as code units is ASCII. */
function textHeapBytes(text: string, bytes: number): number {
	const n = text.length;
	if (n < 2) return estimateStringBytes(text);
	return 16 + align8(bytes === n || !isWide(text) ? n : 2 * n);
}

/** A text of up to this many bytes is copied, and a stored copy read, through one buffer that is used again and again. */
const SCRATCH_BYTES = 64 * 1024;
let scratch: Buffer | undefined;
/** A copy that is decoded from more UTF-16 bytes than this is decoded in pieces of this size: an even number. */
const PIECE_BYTES = 512 * 1024;

/**
 * The copy of 1.3: the text decoded from its bytes in that encoding, the same string as
 * `Buffer.from(text, encoding).toString(encoding)`. `bytes` is the length of that encoding. A well-formed text
 * is decoded from its UTF-8 bytes. One that is not well formed has no UTF-8 bytes that give it back and is
 * decoded from its UTF-16 code units, two bytes each. A text that fits goes through the one buffer, which
 * saves a buffer of its own for every new block; the buffer is wiped after each use, so that it holds nothing
 * of a text.
 */
function decodedCopy(text: string, bytes: number, encoding: "utf8" | "utf16le"): string {
	if (bytes > SCRATCH_BYTES) {
		const buffer = Buffer.from(text, encoding);
		if (encoding === "utf8" || bytes <= PIECE_BYTES) return buffer.toString(encoding);
		// Node keeps a string of about a million code units or more that it decodes from UTF-16 outside the heap,
		// where `heapBytes` would not find it. Such a copy is decoded in pieces and joined; the caller compares it
		// with the text, and that comparison makes it one flat string in the heap.
		let copy = "";
		for (let at = 0; at < bytes; at += PIECE_BYTES)
			copy += buffer.toString(encoding, at, Math.min(bytes, at + PIECE_BYTES));
		return copy;
	}
	if (scratch === undefined) scratch = Buffer.alloc(SCRATCH_BYTES);
	const written = scratch.write(text, 0, bytes, encoding);
	try {
		return scratch.toString(encoding, 0, written);
	} finally {
		scratch.fill(0, 0, written);
	}
}

/**
 * A string of its own with the same code units: it is flat and points into no other string (1.3). It is
 * decoded from the UTF-8 bytes of the text when the text is well formed and from its UTF-16 code units when
 * not. A string whose copy cannot be made is returned as given.
 */
function ownString(text: string): string {
	try {
		const copy = text.isWellFormed()
			? decodedCopy(text, Buffer.byteLength(text, "utf8"), "utf8")
			: decodedCopy(text, 2 * text.length, "utf16le");
		return copy === text ? copy : text;
	} catch {
		return text;
	}
}

// --- the arena -----------------------------------------------------------------

/**
 * A live block. A block in memory has `text`, the kept copy. A lazy block has `key` in its place, the content
 * key under which the store holds the text, and no text.
 *
 * A block whose handle is not the key of its text has three fields more, and only such a block has them:
 * `chain`, the key of its text (the one string that the table of chains has as its key), and `prev` and `next`,
 * its neighbours among the blocks of that key whose handle is not the key. The blocks of a key are a list that
 * goes through the blocks themselves: there is no object and no array for it, so every byte of it is a field
 * of a block and is counted as such.
 */
interface Block {
	handle: Handle;
	text?: string;
	key?: string;
	count: number;
	bytes: number;
	chain?: string;
	prev?: Block;
	next?: Block;
}

/**
 * The formula of `stats().heapBytes`, in bytes of the heap of Node 22 on a 64-bit machine:
 *
 *   ARENA_BYTES                                  the arena itself: an object of nineteen fields
 *   + 72 + 28 * capacity                         the table from handle to block (see below)
 *   + for every live block:
 *       BLOCK_BYTES                              an object of four fields: handle, text or content key, count, bytes
 *       + estimateStringBytes(handle)            the one handle string (80 for a SHA-256 key)
 *       + estimateStringBytes(text)              the kept text; nothing for a lazy block
 *       + estimateStringBytes(content key)       only for a lazy block under a hash of the host: with the default
 *                                                hash the content key is the handle string or the key string of
 *                                                its chain, kept once
 *   + only while there are live blocks whose handle is not their key (a chain: such blocks of one key):
 *       72 + 28 * capacity of chains             the table from key to the first block of its chain
 *       + for every chain: estimateStringBytes(key)   the key string of the table, a string of its own
 *       + for every block whose handle is not its key: COLLIDED_BYTES, its three fields more
 *
 * A lazy block is its reference: 56 + 80 bytes and its slot. Its text is on the store.
 *
 * A chain has no list and no object of its own: its blocks point at each other. So a chain of one block and
 * a chain of thousands are counted exactly, and nothing depends on the room that the engine gives an array.
 *
 * The capacity of a table is the one that the engine holds. For a table that was only filled it is the
 * capacity of `estimateMapBytes(entries)`. After entries were removed it can be larger: the engine halves a
 * table only when it is less than a quarter full, and it rebuilds a full table at the same capacity when
 * half of it or more are deleted entries, twice as large otherwise. The arena follows these steps for both of
 * its tables, and a session does for its own. The table of chains is let go with its last chain. An arena
 * whose last block was released holds what a new arena holds.
 */
const ARENA_BYTES = 24 + 8 * 21;
const TABLE_BYTES = 72;
const SLOT_BYTES = 28;
const SMALLEST_CAPACITY = 4;
const BLOCK_BYTES = 24 + 8 * 4;
/** A block whose handle is not its key: three fields more, the key of its chain and its two neighbours. */
const COLLIDED_BYTES = 8 * 3;
const DEFAULT_LAZY_FROM = 16384;
const MAX_LAZY_FROM = 2147483647;
const UNREADABLE = "the stored copy of this block cannot be read";
const DIFFERENT = "the stored copy of this block is not the text that was interned";

/** The bytes of the text of a live block, 0 when no live block has the handle. For `SessionBlocks`. */
let blockBytes: (arena: ContextArena, handle: Handle) => number;
/** Whether a value is a `DiskStore` of this file, and the two things the arena uses of one: see section 2. */
let isDiskStore: (value: unknown) => value is DiskStore;
let diskRead: (store: DiskStore, key: string, bytes: number) => string | null;
let diskGet: unknown;

function isStore(value: unknown): value is BlockStore {
	if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
	const store = value as { put?: unknown; get?: unknown; drop?: unknown };
	return typeof store.put === "function" && typeof store.get === "function" && typeof store.drop === "function";
}

export class ContextArena {
	#hash: (text: string) => string;
	/** Whether keys come from a hash of the host: then the arena keeps a string of its own for a key. */
	#ownKeys: boolean;
	/** Where the texts of lazy blocks are, and from how many bytes a new block is lazy. */
	#store: BlockStore | undefined;
	/** The store, when it is a `DiskStore` of this file: its copy is then checked on the bytes, before it is decoded. */
	#disk: DiskStore | undefined;
	#lazyFrom: number;
	#blocks = new Map<Handle, Block>();
	/** By key: the first of the blocks of that key whose handle is not the key. `null` while there is no such block. */
	#chains: Map<string, Block> | null = null;
	#references = 0;
	#bytes = 0;
	#referencedBytes = 0;
	#collisions = 0;
	#lazyBlocks = 0;
	#lazyBytes = 0;
	#textHeap = 0;
	#handleHeap = 0;
	#chainKeyHeap = 0;
	/** The content keys of lazy blocks that are strings of their own (a hash of the host). */
	#contentKeyHeap = 0;
	/** The capacity of `#blocks` in the engine, and the entries deleted since the engine last rebuilt it. */
	#capacity = SMALLEST_CAPACITY;
	#deleted = 0;
	/** The same for `#chains`; at their first values while there is no table of chains. */
	#chainCapacity = SMALLEST_CAPACITY;
	#chainDeleted = 0;

	static {
		blockBytes = (arena, handle) => arena.#blocks.get(handle)?.bytes ?? 0;
	}

	constructor(options?: ArenaOptions) {
		const given = options === undefined || options === null ? undefined : options;
		const hash = given === undefined ? undefined : given.hash;
		const store = given === undefined ? undefined : given.store;
		const lazyFrom = given === undefined ? undefined : given.lazyFrom;
		if (hash !== undefined && typeof hash !== "function") throw new TypeError("hash must be a function");
		if (store !== undefined && !isStore(store))
			throw new TypeError("store must be an object with the functions put, get and drop");
		if (
			lazyFrom !== undefined &&
			(typeof lazyFrom !== "number" || !Number.isInteger(lazyFrom) || lazyFrom < 0 || lazyFrom > MAX_LAZY_FROM)
		) {
			throw new RangeError(`lazyFrom must be an integer from 0 to ${MAX_LAZY_FROM}`);
		}
		this.#hash = hash ?? sha256Hex;
		this.#ownKeys = this.#hash !== sha256Hex;
		this.#store = store;
		this.#disk = store !== undefined && isDiskStore(store) ? store : undefined;
		this.#lazyFrom = lazyFrom ?? DEFAULT_LAZY_FROM;
	}

	/**
	 * The handle of the block that holds this text; the block is made when no live block holds it. One hash of
	 * the text, one comparison when the key finds a block, one copy when the block is new. For a lazy block the
	 * comparison is with the stored copy (one read), and a new one is one `put` on the store.
	 */
	intern(text: string): Handle {
		if (typeof text !== "string") throw new TypeError("text must be a string");
		const key = this.#hash(text);
		if (typeof key !== "string") throw new TypeError("hash must return a string");
		const blocks = this.#blocks;
		// The key finds, the text decides. A block under the key itself may belong to another key (the key
		// of this text can be a candidate handle of a shorter key); its text then differs.
		const first = blocks.get(key);
		let found: Block | undefined;
		// What a lazy block is compared by: the bytes of the text and its content key. Made when first needed.
		let wellFormed: boolean | undefined;
		let bytes = -1;
		let contentKey: string | undefined;
		// The first block of the chain of this key; the others follow it by `next`.
		let head: Block | undefined;
		if (first !== undefined && first.text === text) {
			found = first;
		} else if (first !== undefined || this.#chains !== null) {
			if (this.#chains !== null) head = this.#chains.get(key);
			// The block under the key, then the live blocks of this key under its other candidates. The block
			// under the key can belong to the chain of another key: its neighbours are not followed.
			let upNext = first;
			let chained = false;
			for (;;) {
				if (upNext === undefined) {
					if (chained || head === undefined) break;
					chained = true;
					upNext = head;
				}
				const candidate: Block = upNext;
				upNext = chained ? candidate.next : undefined;
				const kept = candidate.text;
				if (kept !== undefined) {
					if (kept === text) {
						found = candidate;
						break;
					}
					continue;
				}
				// A lazy block holds a well-formed text: a text that is not well formed is never its text.
				if (wellFormed === undefined) {
					wellFormed = text.isWellFormed();
					bytes = Buffer.byteLength(text, "utf8");
				}
				if (!wellFormed || candidate.bytes !== bytes) continue;
				if (contentKey === undefined) contentKey = this.#ownKeys ? sha256Hex(text) : key;
				if (candidate.key !== contentKey) continue;
				// Bytes and content key are those of the text: the stored copy decides. One read, one comparison.
				let stored: unknown;
				try {
					stored = (this.#store as BlockStore).get(contentKey);
				} catch (error) {
					throw new CorruptBlockError(UNREADABLE, { cause: error });
				}
				if (stored !== text) throw new CorruptBlockError(DIFFERENT);
				found = candidate;
				break;
			}
		}
		if (found !== undefined) {
			// Nothing of the string that was given is kept: the handle is the one string of the block.
			found.count++;
			this.#references++;
			this.#referencedBytes += found.bytes;
			return found.handle;
		}

		// A new block. Everything that can fail comes before the first change.
		if (wellFormed === undefined) {
			wellFormed = text.isWellFormed();
			bytes = Buffer.byteLength(text, "utf8");
		}
		const store = this.#store;
		const lazy = store !== undefined && wellFormed && bytes >= this.#lazyFrom;
		let kept = text;
		if (lazy) {
			if (contentKey === undefined) contentKey = this.#ownKeys ? sha256Hex(text) : key;
		} else {
			// 1.3: decoded from the UTF-8 bytes of a well-formed text, from the UTF-16 code units of any other.
			try {
				const copy = wellFormed ? decodedCopy(text, bytes, "utf8") : decodedCopy(text, 2 * text.length, "utf16le");
				// The copy is the text, code unit for code unit; were it not, the text is kept as given.
				if (copy === text) kept = copy;
			} catch {
				// No room for a copy: the text is kept as given. It is never refused.
			}
		}

		let handle: Handle;
		// The key string of its chain, for a block that comes under another candidate than the key.
		let chainKey: string | undefined;
		if (first === undefined) {
			// The first candidate handle, the key itself, is free. A SHA-256 digest is a new flat string.
			handle = this.#ownKeys ? ownString(key) : key;
		} else {
			let n = 1;
			let candidate = `${key}#${n}`;
			while (blocks.has(candidate)) candidate = `${key}#${++n}`;
			handle = ownString(candidate);
			chainKey = head === undefined ? ownString(key) : (head.chain as string);
		}
		// The text of a lazy block goes to the store before the block exists. When `put` throws, nothing has changed.
		if (lazy) (store as BlockStore).put(contentKey as string, text);

		// A block of a chain comes behind the first one, which stays the one that the table of chains names.
		const behind = chainKey === undefined ? undefined : head;
		const before = behind === undefined ? undefined : behind.next;
		let block: Block;
		if (lazy) {
			// One string where one is enough: the content key is the handle, or the key of the chain (default hash).
			let ownKey = contentKey as string;
			if (ownKey === handle) ownKey = handle;
			else if (!this.#ownKeys && chainKey !== undefined) ownKey = chainKey;
			else this.#contentKeyHeap += estimateStringBytes(ownKey);
			block =
				chainKey === undefined
					? { handle, key: ownKey, count: 1, bytes }
					: { handle, key: ownKey, count: 1, bytes, chain: chainKey, prev: behind, next: before };
			this.#lazyBlocks++;
			this.#lazyBytes += bytes;
		} else {
			block =
				chainKey === undefined
					? { handle, text: kept, count: 1, bytes }
					: { handle, text: kept, count: 1, bytes, chain: chainKey, prev: behind, next: before };
			this.#textHeap += textHeapBytes(kept, bytes);
		}
		// A full table is rebuilt by the engine: twice as large, or as large when half of it are deleted entries.
		if (blocks.size + this.#deleted >= this.#capacity) {
			if (this.#deleted < this.#capacity / 2) this.#capacity *= 2;
			this.#deleted = 0;
		}
		blocks.set(handle, block);
		if (chainKey !== undefined) {
			if (behind !== undefined) {
				if (before !== undefined) before.prev = block;
				behind.next = block;
			} else {
				// The first block of a new chain: one entry of the table of chains, which the engine rebuilds like any table.
				let chains = this.#chains;
				if (chains === null) {
					chains = new Map();
					this.#chains = chains;
				}
				if (chains.size + this.#chainDeleted >= this.#chainCapacity) {
					if (this.#chainDeleted < this.#chainCapacity / 2) this.#chainCapacity *= 2;
					this.#chainDeleted = 0;
				}
				chains.set(chainKey, block);
				this.#chainKeyHeap += estimateStringBytes(chainKey);
			}
			this.#collisions++;
		}
		this.#references++;
		this.#bytes += bytes;
		this.#referencedBytes += bytes;
		this.#handleHeap += estimateStringBytes(handle);
		return handle;
	}

	/**
	 * The text of the live block with this handle. The text of a lazy block is read from the store at every
	 * call and checked: a string, with the bytes of the block, whose SHA-256 is the content key. Nothing of it
	 * is kept.
	 */
	get(handle: Handle): string {
		const block = this.#blocks.get(handle);
		if (block === undefined) throw new RangeError("no live block has this handle");
		const text = block.text;
		if (text !== undefined) return text;
		const key = block.key as string;
		const store = this.#store as BlockStore;
		let stored: unknown;
		const disk = this.#disk;
		if (disk !== undefined && disk.get === diskGet) {
			// The copy on disk of this file: the bytes are read once, length and hash are checked on the bytes,
			// and they are decoded once. It is what `store.get` and the check below do, with one pass less.
			try {
				stored = diskRead(disk, key, block.bytes);
			} catch (error) {
				throw new CorruptBlockError(UNREADABLE, { cause: error });
			}
			if (stored === null) throw new CorruptBlockError(DIFFERENT);
			return stored as string;
		}
		try {
			stored = store.get(key);
		} catch (error) {
			throw new CorruptBlockError(UNREADABLE, { cause: error });
		}
		// A lazy block holds a well-formed text; one that is not well formed can have the same bytes and is not it.
		if (
			typeof stored !== "string" ||
			Buffer.byteLength(stored, "utf8") !== block.bytes ||
			!stored.isWellFormed() ||
			sha256Hex(stored) !== key
		) {
			throw new CorruptBlockError(DIFFERENT);
		}
		return stored;
	}

	/** Whether a live block has this handle. Takes any value. */
	has(handle: Handle): boolean {
		return this.#blocks.has(handle);
	}

	/** The count of the live block with this handle, 0 when there is none. Takes any value. */
	count(handle: Handle): number {
		const block = this.#blocks.get(handle);
		return block === undefined ? 0 : block.count;
	}

	/**
	 * Takes 1 from the count of the block. `true` when the block is removed: the arena then holds nothing of it.
	 * A lazy block is removed first and dropped on the store after; an error of `drop` passes.
	 */
	release(handle: Handle): boolean {
		const blocks = this.#blocks;
		const block = blocks.get(handle);
		if (block === undefined) throw new RangeError("no live block has this handle");
		this.#references--;
		this.#referencedBytes -= block.bytes;
		block.count--;
		if (block.count > 0) return false;
		blocks.delete(block.handle);
		// A table that is less than a quarter full is halved by the engine.
		this.#deleted++;
		if (blocks.size < this.#capacity / 4) {
			this.#capacity = Math.max(SMALLEST_CAPACITY, this.#capacity / 2);
			this.#deleted = 0;
		}
		this.#bytes -= block.bytes;
		this.#handleHeap -= estimateStringBytes(block.handle);
		const text = block.text;
		const key = block.key;
		if (text !== undefined) {
			this.#textHeap -= textHeapBytes(text, block.bytes);
		} else {
			this.#lazyBlocks--;
			this.#lazyBytes -= block.bytes;
			if (this.#ownKeys && key !== block.handle) this.#contentKeyHeap -= estimateStringBytes(key as string);
		}
		const chainKey = block.chain;
		if (chainKey !== undefined) {
			// Out of its chain: its neighbours point at each other.
			const prev = block.prev;
			const next = block.next;
			if (next !== undefined) next.prev = prev;
			if (prev !== undefined) {
				prev.next = next;
			} else {
				// It was the first of its chain: the next one takes its place in the table, or the chain goes.
				const chains = this.#chains as Map<string, Block>;
				if (next !== undefined) {
					chains.set(chainKey, next);
				} else {
					chains.delete(chainKey);
					this.#chainKeyHeap -= estimateStringBytes(chainKey);
					this.#chainDeleted++;
					if (chains.size < this.#chainCapacity / 4) {
						this.#chainCapacity = Math.max(SMALLEST_CAPACITY, this.#chainCapacity / 2);
						this.#chainDeleted = 0;
					}
					// The table of chains goes with its last chain: nothing is kept of keys that once collided.
					if (chains.size === 0) {
						this.#chains = null;
						this.#chainCapacity = SMALLEST_CAPACITY;
						this.#chainDeleted = 0;
					}
				}
			}
			this.#collisions--;
		}
		if (blocks.size === 0) {
			// An emptied arena is a new arena: a table of the smallest size, and nothing else.
			blocks.clear();
			this.#capacity = SMALLEST_CAPACITY;
			this.#deleted = 0;
		}
		if (text === undefined) (this.#store as BlockStore).drop(key as string);
		return true;
	}

	stats(): ArenaStats {
		const blocks = this.#blocks.size;
		let heapBytes =
			ARENA_BYTES +
			TABLE_BYTES +
			SLOT_BYTES * this.#capacity +
			blocks * BLOCK_BYTES +
			this.#handleHeap +
			this.#textHeap +
			this.#contentKeyHeap;
		if (this.#chains !== null) {
			heapBytes +=
				TABLE_BYTES + SLOT_BYTES * this.#chainCapacity + this.#chainKeyHeap + this.#collisions * COLLIDED_BYTES;
		}
		return {
			blocks,
			references: this.#references,
			bytes: this.#bytes,
			referencedBytes: this.#referencedBytes,
			collisions: this.#collisions,
			heapBytes,
			lazyBlocks: this.#lazyBlocks,
			lazyBytes: this.#lazyBytes,
		};
	}
}

// ---------------------------------------------------------------------------
// 2. Host glue: one table per session
// ---------------------------------------------------------------------------

export interface SessionOptions {
	inlineBelow?: number;
}

export interface SessionStats {
	names: number;
	shared: number;
	inline: number;
	mutable: number;
	bytes: number;
	heapBytes: number;
}

const DEFAULT_INLINE_BELOW = 64;
const MAX_INLINE_BELOW = 1000000;

/** A text that the session keeps itself: inline (short) or mutable (the host may replace it soon). */
interface Own {
	text: string;
	mutable: boolean;
}

/**
 * The formula of `SessionBlocks.stats().heapBytes`:
 *
 *   SESSION_BYTES                                the session itself: an object of five fields (64 bytes)
 *   + 72 + 28 * capacity                         the table from name to value
 *   + for every name: estimateStringBytes(name)
 *   + for every inline and every mutable text: estimateStringBytes(text) + OWN_BYTES
 *
 * The capacity is the one that the engine holds, followed as the arena follows its own (see there). For a
 * table that was only filled the second line is `estimateMapBytes(names)`; after names were deleted the
 * engine keeps a larger table, up to four times the slots, and that is what is counted.
 *
 * A shared text adds nothing to its slot and its name: the value in the slot is the handle string of the
 * arena, a pointer. An inline or mutable text is held in an object of two fields (40 bytes, below the 64 that
 * the contract allows for a name).
 */
const SESSION_BYTES = 24 + 8 * 5;
const OWN_BYTES = 24 + 8 * 2;

export class SessionBlocks {
	#arena: ContextArena;
	#inlineBelow: number;
	/** By name, in the order in which the names were first set: a handle of the arena (shared) or a text of its own. */
	#table = new Map<string, Handle | Own>();
	/** The capacity of `#table` in the engine, and the names deleted since the engine last rebuilt it. */
	#capacity = SMALLEST_CAPACITY;
	#deleted = 0;

	constructor(arena: ContextArena, options?: SessionOptions) {
		if (!(arena instanceof ContextArena)) throw new TypeError("arena must be a ContextArena");
		const inlineBelow = options === undefined || options === null ? undefined : options.inlineBelow;
		if (
			inlineBelow !== undefined &&
			(typeof inlineBelow !== "number" ||
				!Number.isInteger(inlineBelow) ||
				inlineBelow < 0 ||
				inlineBelow > MAX_INLINE_BELOW)
		) {
			throw new RangeError(`inlineBelow must be an integer from 0 to ${MAX_INLINE_BELOW}`);
		}
		this.#arena = arena;
		this.#inlineBelow = inlineBelow ?? DEFAULT_INLINE_BELOW;
	}

	/**
	 * Stores a text under a name. An immutable text of `inlineBelow` code units or more is shared through the
	 * arena; a shorter one is kept here, as a string of its own; a mutable one is kept as the string it is.
	 */
	set(name: string, text: string, mutable?: boolean): void {
		if (typeof name !== "string") throw new TypeError("name must be a string");
		if (typeof text !== "string") throw new TypeError("text must be a string");
		const table = this.#table;
		const old = table.get(name);
		let value: Handle | Own;
		if (mutable === true) {
			// A text that is replaced again and again (a result that streams) costs one pointer each time.
			if (old !== undefined && typeof old !== "string" && old.mutable) {
				old.text = text;
				return;
			}
			value = { text, mutable: true };
		} else if (text.length >= this.#inlineBelow) {
			// When `intern` throws, nothing has changed.
			value = this.#arena.intern(text);
		} else {
			value = { text: ownString(text), mutable: false };
		}
		if (old === undefined) {
			// A new name. A full table is rebuilt by the engine: twice as large, or as large when half of it are deleted entries.
			if (table.size + this.#deleted >= this.#capacity) {
				if (this.#deleted < this.#capacity / 2) this.#capacity *= 2;
				this.#deleted = 0;
			}
			table.set(ownString(name), value);
			return;
		}
		// The new value is stored first, the old one let go after: the same text again keeps its count.
		table.set(name, value);
		if (typeof old === "string") this.#arena.release(old);
	}

	/** The text under the name, exactly; `undefined` when the name is not there. A lazy text is read through the arena. */
	get(name: string): string | undefined {
		const value = this.#table.get(name);
		if (value === undefined) return undefined;
		return typeof value === "string" ? this.#arena.get(value) : value.text;
	}

	has(name: string): boolean {
		return this.#table.has(name);
	}

	/** Lets the value go: for a shared text, one release of its handle. `false` when the name was not there. */
	delete(name: string): boolean {
		const table = this.#table;
		const value = table.get(name);
		if (value === undefined) return false;
		table.delete(name);
		// A table that is less than a quarter full is halved by the engine.
		this.#deleted++;
		if (table.size < this.#capacity / 4) {
			this.#capacity = Math.max(SMALLEST_CAPACITY, this.#capacity / 2);
			this.#deleted = 0;
		}
		if (typeof value === "string") this.#arena.release(value);
		return true;
	}

	/** A new list of the names, in the order in which they were first set. */
	names(): string[] {
		return Array.from(this.#table.keys());
	}

	/** Deletes every name. The session is empty afterwards and can be used again. */
	dispose(): void {
		const table = this.#table;
		if (table.size === 0) return;
		this.#table = new Map();
		this.#capacity = SMALLEST_CAPACITY;
		this.#deleted = 0;
		// Every handle is released, also when one release fails (a handle that somebody else released).
		let failed = false;
		let failure: unknown;
		for (const value of table.values()) {
			if (typeof value !== "string") continue;
			try {
				this.#arena.release(value);
			} catch (error) {
				if (!failed) {
					failed = true;
					failure = error;
				}
			}
		}
		if (failed) throw failure;
	}

	stats(): SessionStats {
		const table = this.#table;
		let shared = 0;
		let inline = 0;
		let mutable = 0;
		let bytes = 0;
		let heapBytes = SESSION_BYTES + TABLE_BYTES + SLOT_BYTES * this.#capacity;
		for (const [name, value] of table) {
			heapBytes += estimateStringBytes(name);
			if (typeof value === "string") {
				shared++;
				bytes += blockBytes(this.#arena, value);
			} else {
				if (value.mutable) mutable++;
				else inline++;
				bytes += Buffer.byteLength(value.text, "utf8");
				heapBytes += estimateStringBytes(value.text) + OWN_BYTES;
			}
		}
		return { names: table.size, shared, inline, mutable, bytes, heapBytes };
	}
}

// ---------------------------------------------------------------------------
// 2. Host glue: the copy on disk
// ---------------------------------------------------------------------------

export interface DiskStoreOptions {
	owner?: string;
}

const KEY_RULE = "a key is 64 lower-case hexadecimal digits";
const OWNER_RULE = "an owner name is 1 to 64 characters out of A-Z a-z 0-9 . _ -, the first not a dot";
const NOT_HELD = "the store does not hold this key";
/** How often a store publishes again when another store takes the shared copy away under it. Then it keeps its own file. */
const PUBLISH_ROUNDS = 64;

/** A key becomes a file name: 64 lower-case hexadecimal digits and nothing else. */
function isKey(key: unknown): key is string {
	if (typeof key !== "string" || key.length !== 64) return false;
	for (let i = 0; i < 64; i++) {
		const c = key.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
	}
	return true;
}

/** An owner name becomes a folder name: 1 to 64 characters out of A-Z a-z 0-9 . _ -, the first not a dot. */
function isOwner(owner: unknown): owner is string {
	if (typeof owner !== "string" || owner.length < 1 || owner.length > 64 || owner.charCodeAt(0) === 46) return false;
	for (let i = 0; i < owner.length; i++) {
		const c = owner.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95))
			return false;
	}
	return true;
}

const codeOf = (error: unknown): unknown =>
	error === null || error === undefined ? undefined : (error as { code?: unknown }).code;

let tmpToken: string | undefined;
let tmpSerial = 0;
/** A name for a temporary file that no other store and no other call uses: the process, random digits, a number. */
function tmpName(): string {
	if (tmpToken === undefined) tmpToken = `${process.pid}-${randomBytes(6).toString("hex")}`;
	return `tmp-${tmpToken}-${(tmpSerial++).toString(36)}`;
}

/** Size and link count of the regular file with this name; `undefined` when there is none. */
function fileAt(path: string): { size: number; nlink: number } | undefined {
	try {
		const found = lstatSync(path, { throwIfNoEntry: false });
		return found?.isFile() ? found : undefined;
	} catch {
		return undefined;
	}
}

/** Removes a name that may be gone already. */
function removeName(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// it is gone
	}
}

/**
 * Removes the shared copy when no owner links it. `folder` is a folder that only the caller writes to.
 *
 * A link count of 1 means that the name in `blocks` is the only name of the file. Between that look and a
 * removal another store could link the file. So the file is first renamed into `folder`: from then on no
 * store can reach it, because stores link a shared copy by its name in `blocks` only, and its link count can
 * only fall. If it is still 1, nobody links the file and it is removed. If it is higher, a store linked it in
 * between: the file gets its name in `blocks` back, and the caller looks again, because that store may have
 * dropped it since and found no shared copy to remove. No step removes a file that an owner links, and the
 * caller that leaves a shared copy behind has seen an owner link it under its name in `blocks`: the drop of
 * that owner comes after and removes it.
 */
function retireShared(shared: string, folder: string): void {
	for (;;) {
		const there = fileAt(shared);
		if (there === undefined || there.nlink > 1) return;
		const aside = folder + sep + tmpName();
		try {
			renameSync(shared, aside);
		} catch (error) {
			// Another store removed it, or took it aside, first.
			if (codeOf(error) === "ENOENT") return;
			throw error;
		}
		let back = false;
		try {
			const moved = fileAt(aside);
			if (moved !== undefined && moved.nlink > 1) {
				try {
					linkSync(aside, shared);
					back = true;
				} catch {
					// Another store published its own copy in the meantime: the owners of this file keep it as their own.
				}
			}
		} finally {
			unlinkSync(aside);
		}
		if (!back) return;
	}
}

/**
 * Empties the folder of an owner and removes it: every file in it, and for every link the shared copy when no
 * other owner links it. Returns the number of links removed, 0 when there is no such folder.
 */
function clearFolder(blocks: string, folder: string): number {
	let names: string[];
	try {
		names = readdirSync(folder);
	} catch (error) {
		if (codeOf(error) === "ENOENT") return 0;
		throw error;
	}
	let links = 0;
	let failed = false;
	let failure: unknown;
	for (const name of names) {
		try {
			unlinkSync(folder + sep + name);
			if (isKey(name)) {
				links++;
				retireShared(blocks + sep + name, folder);
			}
		} catch (error) {
			if (!failed && codeOf(error) !== "ENOENT") {
				failed = true;
				failure = error;
			}
		}
	}
	try {
		rmdirSync(folder);
	} catch (error) {
		if (!failed) {
			failed = true;
			failure = error;
		}
	}
	if (failed) throw failure;
	return links;
}

/**
 * The bytes of a file as text, when the file has `bytes` bytes whose SHA-256 is `key`; `null` otherwise. The
 * bytes are read once, checked as bytes and decoded once. Up to 64 KiB they go through the one buffer, which is
 * wiped after.
 */
function readChecked(path: string, key: string, bytes: number): string | null {
	if (bytes >= SCRATCH_BYTES) {
		const data = readFileSync(path);
		return data.length === bytes && digest("sha256", data, "hex") === key ? data.toString("utf8") : null;
	}
	if (scratch === undefined) scratch = Buffer.alloc(SCRATCH_BYTES);
	const buffer = scratch;
	const fd = openSync(path, "r");
	let read = 0;
	try {
		try {
			// One byte more than the block has is asked for: a longer file is seen.
			for (;;) {
				const n = readSync(fd, buffer, read, bytes + 1 - read, null);
				if (n === 0) break;
				read += n;
				if (read > bytes) break;
			}
		} finally {
			closeSync(fd);
		}
		if (read !== bytes || digest("sha256", buffer.subarray(0, read), "hex") !== key) return null;
		return buffer.toString("utf8", 0, read);
	} finally {
		buffer.fill(0, 0, read);
	}
}

/**
 * The bytes of a file as text. A file below 64 KiB is read with one call into the one buffer and decoded from
 * there; the buffer is wiped after. A larger one is read by the engine.
 */
function readText(path: string): string {
	if (scratch === undefined) scratch = Buffer.alloc(SCRATCH_BYTES);
	const buffer = scratch;
	const fd = openSync(path, "r");
	let read = 0;
	let whole = false;
	try {
		try {
			while (read < SCRATCH_BYTES) {
				const n = readSync(fd, buffer, read, SCRATCH_BYTES - read, null);
				if (n === 0) {
					whole = true;
					break;
				}
				read += n;
			}
		} finally {
			closeSync(fd);
		}
		return whole ? buffer.toString("utf8", 0, read) : readFileSync(path, "utf8");
	} finally {
		buffer.fill(0, 0, read);
	}
}

/**
 * One copy on disk for every process. `<dir>/blocks/<key>` is the shared copy of a content, and
 * `<dir>/owners/<owner>/<key>` is a hard link to it, one for every store that holds the content. No lock, no
 * waiting: every step is one call of the file system that either happens as a whole or not at all (a link, a
 * rename, an unlink), and a store that finds its step undone by another store takes the next step.
 *
 * What a store holds is what its folder holds: the store keeps no table of keys in memory. Only a key that
 * was put more than once has a count in memory.
 *
 * Why no step takes a file away from an owner that links it:
 *   - a store removes names in its own folder only, and one name in `blocks`, in `retireShared`;
 *   - a file lives as long as it has a name, so the link of an owner keeps the bytes whatever happens to the
 *     name in `blocks`;
 *   - nothing ever writes into a file that has a key as its name: a file is written under a temporary name
 *     and gets its key name by a rename or a link when it is complete.
 */
export class DiskStore implements BlockStore {
	readonly owner: string;
	#blocks: string;
	#folder: string;
	/** The puts above the first, for the keys that were put more than once. */
	#extra: Map<string, number> | null = null;
	#closed = false;

	static {
		isDiskStore = (value: unknown): value is DiskStore =>
			typeof value === "object" && value !== null && #folder in value;
		diskRead = (store, key, bytes) => {
			if (store.#closed) throw new Error("the store is closed");
			try {
				return readChecked(store.#folder + sep + key, key, bytes);
			} catch (error) {
				if (codeOf(error) === "ENOENT") throw new RangeError(NOT_HELD);
				throw error;
			}
		};
	}

	constructor(dir: string, options?: DiskStoreOptions) {
		if (typeof dir !== "string" || dir === "") throw new TypeError("dir must be a string that is not empty");
		const given = options === undefined || options === null ? undefined : options.owner;
		if (given !== undefined && !isOwner(given)) throw new RangeError(OWNER_RULE);
		const owner = given ?? `p${process.pid}-${randomBytes(6).toString("hex")}`;
		const root = resolve(dir);
		const blocks = join(root, "blocks");
		const owners = join(root, "owners");
		mkdirSync(root, { recursive: true, mode: 0o700 });
		mkdirSync(blocks, { recursive: true, mode: 0o700 });
		mkdirSync(owners, { recursive: true, mode: 0o700 });
		// Not recursive: a folder that is there belongs to another store, and the error (EEXIST) passes.
		const folder = join(owners, owner);
		mkdirSync(folder, { mode: 0o700 });
		this.owner = owner;
		this.#blocks = blocks;
		this.#folder = folder;
	}

	/**
	 * Counts the key. The first put makes the link of the owner: a link to the shared copy when there is one of
	 * the size of these bytes, a file of its own otherwise, which it then publishes as the shared copy.
	 */
	put(key: string, text: string): void {
		if (!isKey(key)) throw new RangeError(KEY_RULE);
		if (typeof text !== "string") throw new TypeError("text must be a string");
		if (this.#closed) throw new Error("the store is closed");
		const mine = this.#folder + sep + key;
		if (existsSync(mine)) {
			// The store holds the key: a later put only counts.
			if (this.#extra === null) this.#extra = new Map();
			const more = this.#extra.get(key);
			if (more === undefined) this.#extra.set(Buffer.from(key, "latin1").toString("latin1"), 1);
			else this.#extra.set(key, more + 1);
			return;
		}
		// The store does not hold the key. A count that is left from a link that somebody removed from outside goes.
		if (this.#extra?.delete(key) && this.#extra.size === 0) this.#extra = null;
		const bytes = Buffer.byteLength(text, "utf8");
		const shared = this.#blocks + sep + key;
		// 1. A shared copy of the size of these bytes is linked.
		const there = fileAt(shared);
		if (there !== undefined && there.size === bytes) {
			try {
				linkSync(shared, mine);
				return;
			} catch {
				// Removed in between by a store that dropped it, or a link cannot be made: the store writes its own file.
			}
		}
		// 2. A file of its own: written under a temporary name, complete before it gets the name of the key.
		const fresh = this.#folder + sep + tmpName();
		try {
			writeFileSync(fresh, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
			renameSync(fresh, mine);
		} catch (error) {
			removeName(fresh);
			throw error;
		}
		// Published as the shared copy with a hard link. A link that cannot be made is no error.
		for (let round = 0; round < PUBLISH_ROUNDS; round++) {
			try {
				linkSync(mine, shared);
				return;
			} catch (error) {
				if (codeOf(error) !== "EEXIST") return;
			}
			// Another store published this content in the meantime: its copy takes the place of the own file,
			// so that one copy remains. The copy is linked under a temporary name and renamed over the own file.
			const taken = this.#folder + sep + tmpName();
			try {
				linkSync(shared, taken);
			} catch (error) {
				// Removed again by a store that dropped it: this store publishes again. It does not wait.
				if (codeOf(error) === "ENOENT") continue;
				return;
			}
			try {
				const linked = fileAt(taken);
				// A shared copy of another size is not this content: it is left alone and the own file stays.
				if (linked !== undefined && linked.size === bytes) renameSync(taken, mine);
			} finally {
				removeName(taken);
			}
			return;
		}
	}

	/** The text decoded from the link of the owner. */
	get(key: string): string {
		if (!isKey(key)) throw new RangeError(KEY_RULE);
		if (this.#closed) throw new Error("the store is closed");
		try {
			return readText(this.#folder + sep + key);
		} catch (error) {
			if (codeOf(error) === "ENOENT") throw new RangeError(NOT_HELD);
			throw error;
		}
	}

	/** Takes 1 from the count of the key. At 0 the link of the owner goes, and then the shared copy when no other owner links it. */
	drop(key: string): void {
		if (!isKey(key)) throw new RangeError(KEY_RULE);
		if (this.#closed) throw new Error("the store is closed");
		const extra = this.#extra;
		const more = extra === null ? undefined : extra.get(key);
		if (more !== undefined) {
			// What the store holds is what its folder holds: a link that somebody removed from outside is a key
			// that the store no longer holds, and its count goes with it.
			const held = existsSync(this.#folder + sep + key);
			if (held && more > 1) {
				(extra as Map<string, number>).set(key, more - 1);
			} else {
				(extra as Map<string, number>).delete(key);
				if ((extra as Map<string, number>).size === 0) this.#extra = null;
			}
			if (held) return;
			throw new RangeError(NOT_HELD);
		}
		try {
			unlinkSync(this.#folder + sep + key);
		} catch (error) {
			if (codeOf(error) === "ENOENT") throw new RangeError(NOT_HELD);
			throw error;
		}
		retireShared(this.#blocks + sep + key, this.#folder);
	}

	/** Lets go of everything the store still holds, whatever the counts, and removes the folder of the owner. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#extra = null;
		clearFolder(this.#blocks, this.#folder);
	}
}

diskGet = DiskStore.prototype.get;

/**
 * For an owner whose process is gone: removes every file in the folder of that owner, the folder, and every
 * shared copy that no other owner links then. Returns the number of links removed, 0 when there is no such
 * owner. The host decides that the owner is gone; nothing here looks at a process.
 */
export function removeStoreOwner(dir: string, owner: string): number {
	if (typeof dir !== "string" || dir === "") throw new TypeError("dir must be a string that is not empty");
	if (!isOwner(owner)) throw new RangeError(OWNER_RULE);
	const root = resolve(dir);
	return clearFolder(join(root, "blocks"), join(root, "owners", owner));
}
