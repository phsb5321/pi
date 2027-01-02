/**
 * Types for the HTTP cassette record/replay engine.
 *
 * Cassette JSON layout is compatible with OpenCode's `http-recorder` (`version: 1`,
 * `metadata`, `interactions` with `transport: "http"`, `request`, and `response`).
 * `response` adds optional `statusText` and `durationMs`, which OpenCode ignores on read.
 */

/** JSON-compatible cassette metadata value. */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| ReadonlyArray<JsonValue>
	| { readonly [key: string]: JsonValue };

/** Additional JSON metadata stored with a cassette. */
export type CassetteMetadata = Readonly<Record<string, JsonValue>>;

/** Body encoding used to store a request or response body string. */
export type BodyEncoding = "text" | "base64";

/** Normalized HTTP request representation used for matching and storage. */
export interface RequestSnapshot {
	readonly method: string;
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: string;
	readonly bodyEncoding?: BodyEncoding;
}

/** Normalized HTTP response representation stored in a cassette. */
export interface ResponseSnapshot {
	readonly status: number;
	readonly statusText: string;
	readonly headers: Record<string, string>;
	readonly body: string;
	readonly bodyEncoding?: BodyEncoding;
	readonly durationMs?: number;
}

/** One recorded HTTP request/response pair. */
export interface RecordedInteraction {
	readonly transport: "http";
	readonly request: RequestSnapshot;
	readonly response: ResponseSnapshot;
}

/** Alias matching OpenCode's `HttpInteraction`. */
export type HttpInteraction = RecordedInteraction;

/** Cassette file format. */
export interface Cassette {
	readonly version: 1;
	readonly metadata?: CassetteMetadata;
	readonly interactions: ReadonlyArray<RecordedInteraction>;
}

/** Returns whether an incoming HTTP request matches a recorded request. */
export type RequestMatcher = (incoming: RequestSnapshot, recorded: RequestSnapshot) => boolean;

/** Additive redaction and header-preservation policy (matches OpenCode `RedactOptions`). */
export interface RedactOptions {
	readonly headers?: ReadonlyArray<string>;
	readonly allowRequestHeaders?: ReadonlyArray<string>;
	readonly allowResponseHeaders?: ReadonlyArray<string>;
	readonly queryParameters?: ReadonlyArray<string>;
	readonly jsonFields?: ReadonlyArray<string>;
	readonly url?: (url: string) => string;
	readonly body?: (body: string) => string;
}

/** Options shared by HTTP recorder APIs (matches OpenCode `RecorderOptions`). */
export interface RecorderOptions {
	readonly directory?: string;
	readonly metadata?: CassetteMetadata;
	readonly redact?: RedactOptions;
	readonly match?: RequestMatcher;
}

/** Record, replay, auto (replay if cassette exists, else record), or passthrough. */
export type CassetteMode = "record" | "replay" | "passthrough" | "auto";

/** How replay matches an incoming request against unconsumed interactions. */
export type ReplayMatchPolicy = "any" | "strict";

/** Options for `createCassetteFetch`. */
export interface CassetteFetchOptions {
	readonly cassetteName?: string;
	readonly name?: string;
	readonly mode?: CassetteMode;
	readonly directory?: string;
	readonly metadata?: CassetteMetadata;
	readonly redact?: RedactOptions;
	readonly match?: RequestMatcher;
	/** Replay matching policy: "any" (default) scans unconsumed interactions; "strict" only checks the next unconsumed. */
	readonly replayMatch?: ReplayMatchPolicy;
	/** Simulate recorded response `durationMs` during replay. Default false. */
	readonly simulateDelay?: boolean;
	/** Underlying fetch implementation used in record/passthrough modes. Defaults to global fetch. */
	readonly fetch?: typeof fetch;
}

/** Options for `redactRequestSnapshot` / `redactResponseSnapshot`. */
export type { RedactOptions as SnapshotRedactOptions };
