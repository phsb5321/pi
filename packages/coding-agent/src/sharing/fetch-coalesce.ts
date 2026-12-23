/**
 * In-flight sharing for `fetch`: requests that are the same byte for byte share one upstream call.
 *
 * Several sessions of one process can send the same request at the same moment. `createCoalescingFetch` wraps
 * a `fetch` so that such a request is sent once: the first caller starts the upstream call, every later caller
 * with the same key joins it while it is in flight, and each caller gets a `Response` of its own with the
 * upstream's status, headers and body bytes. Nothing is kept once the call has ended: the next request with
 * that key is sent again.
 *
 * The key is exact: the method, the URL, every header (names in lower case, values as they are), every other
 * option, the kind of the body and its bytes. Requests with different credentials or tenants differ in a
 * header and never share. A request without a body, a `Request` object and a request whose body cannot be read
 * twice (a stream, a form, a blob) are passed to the wrapped `fetch` untouched.
 *
 * An answer in flight is held once, with a position per caller: a caller that reads slowly loses nothing and
 * delays nobody. It can be joined while its body is not longer than the join window. A longer answer keeps
 * streaming to the callers it has, which free its start as they read it, and a new request with that key
 * starts its own call. A caller that aborts leaves alone; the upstream call is aborted when its last caller
 * has left. Nothing is refused, queued or delayed, and no process is signalled.
 */
import { createHash } from "node:crypto";

/** A `fetch` implementation. */
export type FetchFunction = typeof globalThis.fetch;

type FetchInput = Parameters<FetchFunction>[0];
type FetchInit = NonNullable<Parameters<FetchFunction>[1]>;

export interface CoalescingFetchOptions {
	/** The join window in bytes: an answer whose body is longer can no longer be joined. Default 8 MiB. */
	joinBytes?: number;
}

export interface CoalescingFetchStats {
	/** Upstream calls that a request with the same key would join now. */
	inFlight: number;
	/** Upstream calls started for requests that can be shared. */
	upstreamCalls: number;
	/** Requests that joined an upstream call instead of starting one. */
	joined: number;
	/** Requests passed straight to the wrapped fetch: sharing is off, or the request cannot be shared. */
	forwarded: number;
}

/** A `fetch` that shares identical requests in flight, with the counters of that sharing. */
export type CoalescingFetch = FetchFunction & { stats(): CoalescingFetchStats };

/**
 * Wraps `baseFetch` so that identical requests in flight share one call of it. `PI_SHARED_FETCH=0` (or
 * `false`, `no`) in the environment makes every call go straight to `baseFetch`; it is read at each call.
 */
export function createCoalescingFetch(
	baseFetch: FetchFunction = globalThis.fetch,
	options: CoalescingFetchOptions = {},
): CoalescingFetch {
	const coalescer = new Coalescer(baseFetch, options.joinBytes ?? DEFAULT_JOIN_BYTES);
	const shared: FetchFunction = (input, init) => coalescer.fetch(input, init);
	const wrapper = Object.assign(shared, { stats: () => coalescer.stats() });
	wrappers.add(wrapper);
	return wrapper;
}

/**
 * The one sharing wrapper of `baseFetch` in this process: every caller that passes the same `fetch` gets the
 * same wrapper, so their requests can meet. A wrapper is returned as it is.
 */
export function sharedFetchFor(baseFetch: FetchFunction): FetchFunction {
	if (wrappers.has(baseFetch)) return baseFetch;
	let shared = sharedFetches.get(baseFetch);
	if (shared === undefined) {
		shared = createCoalescingFetch(baseFetch);
		sharedFetches.set(baseFetch, shared);
	}
	return shared;
}

/** The join window of the uplink contract (rule J1): what an answer in flight may cost while it can be joined. */
const DEFAULT_JOIN_BYTES = 8 * 1024 * 1024;

const wrappers = new WeakSet<FetchFunction>();
const sharedFetches = new WeakMap<FetchFunction, CoalescingFetch>();

/** How the body of an answer ended, if it has. */
type Outcome = { kind: "open" } | { kind: "complete" } | { kind: "failed"; error: unknown };

/** One upstream call and the callers that share its answer. */
interface Flight {
	key: string;
	/** Aborts the upstream call when its last caller has left. */
	upstream: AbortController;
	callers: Set<Caller>;
	/** The upstream's answer, once its head is here, and the reader that takes its body. */
	response: Response | undefined;
	reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	/** The body chunks that a caller may still need, in order; `chunks[0]` is chunk number `first` of the body. */
	chunks: Uint8Array[];
	first: number;
	bytes: number;
	outcome: Outcome;
	/** A new caller can join: the call is in flight and every byte of its body so far is held. */
	joinable: boolean;
}

/** What a caller holds while it waits for the head of the answer. */
interface Waiting {
	input: FetchInput;
	init: FetchInit;
	resolve(answer: Response | PromiseLike<Response>): void;
	reject(reason: unknown): void;
}

/** One caller of a flight: it waits for the head, then reads the body from a position of its own. */
interface Caller {
	flight: Flight;
	waiting: Waiting | undefined;
	/** The caller's body stream, once it has its `Response`. */
	branch: ReadableStreamDefaultController<Uint8Array> | undefined;
	/** The number of the next body chunk this caller takes. */
	next: number;
	/** Ends the wait of a read for the next chunk. */
	wake: (() => void) | undefined;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | undefined;
}

class Coalescer {
	#baseFetch: FetchFunction;
	#joinBytes: number;
	#flights = new Map<string, Flight>();
	#upstreamCalls = 0;
	#joined = 0;
	#forwarded = 0;

	constructor(baseFetch: FetchFunction, joinBytes: number) {
		this.#baseFetch = baseFetch;
		this.#joinBytes = joinBytes;
	}

	stats(): CoalescingFetchStats {
		return {
			inFlight: this.#flights.size,
			upstreamCalls: this.#upstreamCalls,
			joined: this.#joined,
			forwarded: this.#forwarded,
		};
	}

	fetch(input: FetchInput, init: FetchInit | undefined): Promise<Response> {
		const flag = process.env.PI_SHARED_FETCH?.toLowerCase();
		const off = flag === "0" || flag === "false" || flag === "no";
		// A request that is aborted already joins nothing: the wrapped fetch answers it as it always does.
		const key = init === undefined || off || init.signal?.aborted ? undefined : requestKey(input, init);
		if (init === undefined || key === undefined) {
			this.#forwarded++;
			return this.#forward(input, init);
		}
		let flight = this.#flights.get(key);
		if (flight === undefined) flight = this.#launch(key, input, init);
		else this.#joined++;
		return this.#join(flight, input, init);
	}

	/** Called as a plain function: a `fetch` must not see this object as its `this`. */
	#forward(input: FetchInput, init: FetchInit | undefined): Promise<Response> {
		const baseFetch = this.#baseFetch;
		return baseFetch(input, init);
	}

	/** Starts the upstream call with the first caller's request and a signal that belongs to the flight. */
	#launch(key: string, input: FetchInput, init: FetchInit): Flight {
		const flight: Flight = {
			key,
			upstream: new AbortController(),
			callers: new Set(),
			response: undefined,
			reader: undefined,
			chunks: [],
			first: 0,
			bytes: 0,
			outcome: { kind: "open" },
			joinable: true,
		};
		this.#flights.set(key, flight);
		this.#upstreamCalls++;
		let answer: Promise<Response>;
		try {
			answer = Promise.resolve(this.#forward(input, { ...init, signal: flight.upstream.signal }));
		} catch (error) {
			answer = Promise.reject(error);
		}
		answer.then(
			(response) => this.#head(flight, response),
			(error: unknown) => this.#finish(flight, { kind: "failed", error }),
		);
		return flight;
	}

	#join(flight: Flight, input: FetchInput, init: FetchInit): Promise<Response> {
		return new Promise((resolve, reject) => {
			const signal = init.signal ?? undefined;
			const caller: Caller = {
				flight,
				waiting: { input, init, resolve, reject },
				branch: undefined,
				next: 0,
				wake: undefined,
				signal,
				onAbort: undefined,
			};
			flight.callers.add(caller);
			if (signal !== undefined) {
				// A signal can outlive the answer; it must not keep an answer alive that nobody reads any more.
				const weak = new WeakRef(caller);
				caller.onAbort = () => {
					const live = weak.deref();
					if (live !== undefined) this.#abort(live, signal.reason);
				};
				signal.addEventListener("abort", caller.onAbort, { once: true });
			}
			// A caller that comes after the head gets it at once, and the body from its first byte.
			if (flight.response !== undefined) this.#deliver(caller, flight.response);
		});
	}

	/** The head of the upstream's answer is here: every caller gets its `Response` and the body starts to flow. */
	#head(flight: Flight, response: Response): void {
		if (flight.callers.size === 0) {
			// Every caller left while the call was on its way, and it was aborted: an answer that still comes is dropped.
			if (response instanceof Response) response.body?.cancel().catch(() => {});
			return;
		}
		if (!isShareable(response)) {
			this.#fallBack(flight, response);
			return;
		}
		try {
			flight.reader = response.body.getReader();
		} catch (error) {
			this.#finish(flight, { kind: "failed", error });
			return;
		}
		flight.response = response;
		for (const caller of flight.callers) this.#deliver(caller, response);
		void this.#pump(flight, flight.reader);
	}

	/**
	 * An answer that cannot be handed out more than once (no body, a status a `Response` cannot be made with,
	 * not a `Response` of this runtime): the first caller gets it as it is, and the request of every other
	 * caller goes to the wrapped fetch by itself. The first caller stays, so its signal still aborts the call.
	 */
	#fallBack(flight: Flight, response: Response): void {
		this.#close(flight);
		const [first, ...others] = flight.callers;
		for (const caller of others) {
			const waiting = caller.waiting;
			caller.waiting = undefined;
			this.#leave(caller, undefined);
			if (waiting === undefined) continue;
			this.#forwarded++;
			try {
				waiting.resolve(this.#forward(waiting.input, waiting.init));
			} catch (error) {
				waiting.reject(error);
			}
		}
		first.waiting?.resolve(response);
		first.waiting = undefined;
	}

	/** Gives a caller its `Response`: the upstream's status and headers, and a body stream of its own. */
	#deliver(caller: Caller, response: Response): void {
		const waiting = caller.waiting;
		if (waiting === undefined) return;
		caller.waiting = undefined;
		try {
			// No queue of its own: the stream asks for a chunk when its reader does, so `next` is what the caller took.
			const body = new ReadableStream<Uint8Array>(
				{
					start: (controller) => {
						caller.branch = controller;
					},
					pull: (controller) => this.#pull(caller, controller),
					cancel: () => this.#leave(caller, undefined),
				},
				{ highWaterMark: 0 },
			);
			const answer = new Response(body, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
			// A `Response` made here has no URL of its own: where the runtime lets it, it says what the upstream's says.
			if (Object.isExtensible(answer)) {
				Object.defineProperties(answer, {
					url: { value: response.url },
					redirected: { value: response.redirected },
				});
			}
			waiting.resolve(answer);
		} catch (error) {
			waiting.reject(error);
			this.#leave(caller, error);
		}
	}

	/** Reads the upstream body once and holds its chunks for the callers. */
	async #pump(flight: Flight, reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				// A custom fetch can return a stream of anything; a `Response` body is bytes.
				if (!(value instanceof Uint8Array)) throw new TypeError("the response body gave a chunk that is not bytes");
				flight.chunks.push(value);
				flight.bytes += value.byteLength;
				if (flight.bytes > this.#joinBytes) this.#close(flight);
				this.#wake(flight);
			}
			this.#finish(flight, { kind: "complete" });
		} catch (error) {
			this.#finish(flight, { kind: "failed", error });
		}
	}

	/** One read of a caller's body stream: the next chunk, the end, or a wait for the upstream. */
	#pull(caller: Caller, controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> | undefined {
		const flight = caller.flight;
		if (!flight.callers.has(caller)) return undefined;
		if (caller.next < flight.first + flight.chunks.length) {
			controller.enqueue(this.#take(caller));
			return undefined;
		}
		if (flight.outcome.kind === "open") {
			return new Promise<void>((resolve) => {
				caller.wake = resolve;
			}).then(() => this.#pull(caller, controller));
		}
		// A caller gets every chunk that came before the body ended, then the end itself.
		if (flight.outcome.kind === "failed") controller.error(flight.outcome.error);
		else controller.close();
		this.#leave(caller, undefined);
		return undefined;
	}

	/**
	 * The caller's next chunk. It is a copy, which the caller may change or transfer without touching what the
	 * others read; the last caller that needs a chunk nobody can join for any more gets the chunk itself.
	 */
	#take(caller: Caller): Uint8Array {
		const flight = caller.flight;
		const index = caller.next++;
		const chunk = flight.chunks[index - flight.first];
		this.#release(flight);
		return flight.first > index ? chunk : new Uint8Array(chunk);
	}

	/** Lets go of the chunks at the start of the body that every caller has taken, once nobody can join. */
	#release(flight: Flight): void {
		if (flight.joinable) return;
		let low = flight.first + flight.chunks.length;
		for (const caller of flight.callers) if (caller.next < low) low = caller.next;
		if (low > flight.first) {
			flight.chunks.splice(0, low - flight.first);
			flight.first = low;
		}
	}

	/** The caller's signal aborted: its `fetch` rejects, or its body ends, with the reason. The others go on. */
	#abort(caller: Caller, reason: unknown): void {
		const waiting = caller.waiting;
		caller.waiting = undefined;
		if (waiting !== undefined) waiting.reject(reason);
		else caller.branch?.error(reason);
		this.#leave(caller, reason);
	}

	/** A caller is done with the answer. When it was the last one, the upstream call has nobody to answer and ends. */
	#leave(caller: Caller, reason: unknown): void {
		const flight = caller.flight;
		if (!flight.callers.delete(caller)) return;
		if (caller.onAbort !== undefined) caller.signal?.removeEventListener("abort", caller.onAbort);
		const wake = caller.wake;
		caller.wake = undefined;
		wake?.();
		if (flight.callers.size === 0 && flight.outcome.kind === "open") {
			this.#close(flight);
			flight.upstream.abort(reason);
			flight.reader?.cancel(reason).catch(() => {});
		}
		this.#release(flight);
	}

	/** The body ended. A caller that still waits for the head gets the failure; a reader finds the end where it is. */
	#finish(flight: Flight, outcome: Outcome): void {
		if (flight.outcome.kind !== "open") return;
		flight.outcome = outcome;
		this.#close(flight);
		if (outcome.kind === "failed") {
			for (const caller of [...flight.callers]) {
				const waiting = caller.waiting;
				if (waiting === undefined) continue;
				caller.waiting = undefined;
				waiting.reject(outcome.error);
				this.#leave(caller, undefined);
			}
		}
		this.#release(flight);
		this.#wake(flight);
	}

	/** No request joins this flight any more: the next one with its key starts a call of its own. */
	#close(flight: Flight): void {
		if (!flight.joinable) return;
		flight.joinable = false;
		if (this.#flights.get(flight.key) === flight) this.#flights.delete(flight.key);
	}

	#wake(flight: Flight): void {
		for (const caller of flight.callers) {
			const wake = caller.wake;
			caller.wake = undefined;
			wake?.();
		}
	}
}

/** Whether every caller can get a `Response` of its own with this answer's head and body. */
function isShareable(answer: unknown): answer is Response & { body: ReadableStream<Uint8Array> } {
	return (
		answer instanceof Response &&
		answer.body !== null &&
		!answer.bodyUsed &&
		!answer.body.locked &&
		answer.status >= 200 &&
		answer.status <= 599 &&
		answer.status !== 204 &&
		answer.status !== 205 &&
		answer.status !== 304 &&
		(answer.type === "basic" || answer.type === "default" || answer.type === "cors")
	);
}

/** Numbers for the objects among the options of requests: two requests share only with the very same object. */
const identities = new WeakMap<object, number>();
let identityCount = 0;

/**
 * The key of a request that can be shared, `undefined` for one that cannot. Requests with the same key are the
 * same request to the wrapped fetch: a text of method, URL, headers and options, then the kind of the body
 * (a string and bytes with the same content are sent with different content types) and its bytes, hashed.
 */
function requestKey(input: FetchInput, init: FetchInit): string | undefined {
	if (typeof input !== "string" && !(input instanceof URL)) return undefined;
	const prototype: unknown = Object.getPrototypeOf(init);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const url = typeof input === "string" ? input : input.href;
	const method = init.method ?? "GET";
	const body = init.body;
	if (body === undefined || body === null) return undefined;
	if (!/^https?:/i.test(url) || /^(?:get|head)$/i.test(method)) return undefined;

	let headers: [string, string][];
	try {
		// Sorted by name, names in lower case, as `fetch` itself reads them.
		headers = [...new Headers(init.headers)];
	} catch {
		// The wrapped fetch says what is wrong with them.
		return undefined;
	}
	const options: [string, string][] = [];
	for (const name of Object.keys(init).sort()) {
		if (name === "method" || name === "headers" || name === "body" || name === "signal") continue;
		const value: unknown = (init as Record<string, unknown>)[name];
		if (value === undefined) continue;
		const text = optionText(value);
		if (text === undefined) return undefined;
		options.push([name, text]);
	}

	const hash = createHash("sha256").update(JSON.stringify([method, url, headers, options]), "utf8");
	if (typeof body === "string") hash.update("\ns").update(body, "utf8");
	else if (body instanceof URLSearchParams) hash.update("\nu").update(body.toString(), "utf8");
	else if (ArrayBuffer.isView(body))
		hash.update("\nb").update(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
	else if (body instanceof ArrayBuffer) hash.update("\nb").update(new Uint8Array(body));
	else return undefined;
	return hash.digest("hex");
}

/** A request option as text: a primitive by its value, an object (a dispatcher, an agent) by its identity. */
function optionText(value: unknown): string | undefined {
	switch (typeof value) {
		case "string":
		case "number":
		case "boolean":
			return `${typeof value}:${value}`;
		case "object":
		case "function": {
			if (value === null) return "null";
			let identity = identities.get(value);
			if (identity === undefined) {
				identity = ++identityCount;
				identities.set(value, identity);
			}
			return `object:${identity}`;
		}
		default:
			return undefined;
	}
}
