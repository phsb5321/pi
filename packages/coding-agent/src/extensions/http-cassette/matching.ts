/**
 * Request snapshotting and matching logic for cassette replay.
 */

import { secretFindings } from "./secrets.ts";
import type { RequestMatcher, RequestSnapshot } from "./types.ts";

/** Headers ignored by default matching because they vary per run or are already redacted. */
export const VOLATILE_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
	"api-key",
	"x-amz-security-token",
	"x-amz-date",
	"x-amz-content-sha256",
	"user-agent",
	"x-request-id",
	"request-id",
	"traceparent",
	"tracestate",
	"baggage",
	"host",
	"content-length",
	"connection",
	"accept-encoding",
]);

export interface DefaultMatchOptions {
	/** When true, only match URL + body + non-volatile headers present in recorded snapshot. Default false (subset ignored). */
	readonly matchHeaders?: boolean;
}

/** Options for `defaultRequestMatcher`. */
export type { DefaultMatchOptions as MatchingOptions };

/**
 * Normalizes a URL for matching: lowercases protocol/hostname, strips hash and default ports,
 * and sorts query parameters alphabetically (stable for repeated keys).
 * Returns `raw` unchanged when the URL cannot be parsed.
 */
export function canonicalUrl(raw: string): string {
	if (!URL.canParse(raw)) return raw;
	const url = new URL(raw);
	url.hash = "";
	const entries = [...url.searchParams.entries()].sort(([ka, va], [kb, vb]) =>
		ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb),
	);
	url.search = "";
	for (const [key, value] of entries) url.searchParams.append(key, value);
	return url.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Recursively sorts JSON object keys so formatting/key-order differences do not break matching. */
export function canonicalizeJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJson);
	if (isRecord(value)) {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonicalizeJson(value[key])]),
		);
	}
	return value;
}

function tryDecodeJson(text: string): { ok: true; value: unknown } | { ok: false } {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false };
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

function canonicalBody(body: string, encoding: string | undefined): string {
	if (encoding === "base64") return body;
	const decoded = tryDecodeJson(body);
	return decoded.ok ? JSON.stringify(canonicalizeJson(decoded.value)) : body;
}

function comparableHeaders(headers: Record<string, string>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		const lower = name.toLowerCase();
		if (!VOLATILE_HEADERS.has(lower)) result[lower] = value;
	}
	return result;
}

/**
 * Default request matcher: compares uppercase method, canonical URL (query order-insensitive),
 * canonical JSON body (key order-insensitive), and non-volatile headers only when `opts.matchHeaders` is true.
 */
export function defaultRequestMatcher(
	incoming: RequestSnapshot,
	recorded: RequestSnapshot,
	opts?: DefaultMatchOptions,
): boolean {
	if (incoming.method.toUpperCase() !== recorded.method.toUpperCase()) return false;
	if (canonicalUrl(incoming.url) !== canonicalUrl(recorded.url)) return false;
	if (canonicalBody(incoming.body, incoming.bodyEncoding) !== canonicalBody(recorded.body, recorded.bodyEncoding)) {
		return false;
	}
	if (opts?.matchHeaders) {
		return (
			JSON.stringify(comparableHeaders(incoming.headers)) === JSON.stringify(comparableHeaders(recorded.headers))
		);
	}
	return true;
}

/** Alias matching OpenCode's `defaultMatcher`. */
export const defaultMatcher: RequestMatcher = (incoming, recorded) => defaultRequestMatcher(incoming, recorded);

/** Canonical snapshot key (kept for parity with OpenCode's `canonicalSnapshot`). */
export function canonicalSnapshot(snapshot: RequestSnapshot): string {
	return JSON.stringify({
		method: snapshot.method.toUpperCase(),
		url: canonicalUrl(snapshot.url),
		headers: comparableHeaders(snapshot.headers),
		body: canonicalBody(snapshot.body, snapshot.bodyEncoding),
	});
}

function headersToRecord(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of headers.entries()) result[key.toLowerCase()] = value;
	return result;
}

const TEXT_CONTENT_TYPES = new Set([
	"application/graphql",
	"application/javascript",
	"application/json",
	"application/sql",
	"application/x-www-form-urlencoded",
	"application/xml",
	"application/yaml",
	"image/svg+xml",
]);

/** Returns whether a Content-Type header represents text that can be stored and redacted as UTF-8. */
export function isTextContentType(contentType: string | null | undefined): boolean {
	const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
	if (!mediaType) return true; // fetch bodies default to text/plain;charset=UTF-8 or empty string
	return (
		mediaType.startsWith("text/") ||
		mediaType.endsWith("+json") ||
		mediaType.endsWith("+xml") ||
		TEXT_CONTENT_TYPES.has(mediaType)
	);
}

/** Snapshots a `Request`, string, or `URL` plus optional `RequestInit` without consuming the caller's Request body. */
export async function snapshotRequest(request: Request | string | URL, init?: RequestInit): Promise<RequestSnapshot> {
	const base =
		request instanceof Request
			? new Request(request.clone(), init)
			: new Request(request instanceof URL ? request.toString() : request, init);
	const headers = headersToRecord(base.headers);
	const contentType = base.headers.get("content-type");
	const method = base.method.toUpperCase();
	let body = "";
	let bodyEncoding: "text" | "base64" | undefined = "text";
	if (method !== "GET" && method !== "HEAD") {
		const bytes = await base.arrayBuffer();
		if (isTextContentType(contentType)) {
			body = new TextDecoder().decode(bytes);
		} else {
			body = Buffer.from(bytes).toString("base64");
			bodyEncoding = "base64";
		}
	}
	return { method, url: base.url, headers, body, ...(bodyEncoding === "base64" ? { bodyEncoding } : {}) };
}

function safeText(value: unknown): string {
	if (value === undefined) return "undefined";
	if (secretFindings(value).length > 0) return JSON.stringify("[REDACTED]");
	const text = JSON.stringify(value);
	if (!text) return typeof value;
	return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

function valueDiffs(expected: unknown, received: unknown, base = "$", limit = 8): Array<string> {
	if (Object.is(expected, received)) return [];
	if (isRecord(expected) && isRecord(received)) {
		return [...new Set([...Object.keys(expected), ...Object.keys(received)])]
			.sort()
			.flatMap((key) => valueDiffs(expected[key], received[key], `${base}.${key}`, limit))
			.slice(0, limit);
	}
	if (Array.isArray(expected) && Array.isArray(received)) {
		return Array.from({ length: Math.max(expected.length, received.length) }, (_, index) => index)
			.flatMap((index) => valueDiffs(expected[index], received[index], `${base}[${index}]`, limit))
			.slice(0, limit);
	}
	return [`${base} expected ${safeText(expected)}, received ${safeText(received)}`];
}

/** Human-readable diff lines between an expected recorded request and an incoming request. */
export function requestDiff(expected: RequestSnapshot, received: RequestSnapshot): Array<string> {
	const lines: string[] = [];
	if (expected.method !== received.method) {
		lines.push("method:", `  expected ${expected.method}, received ${received.method}`);
	}
	if (expected.url !== received.url) {
		lines.push("url:", `  expected ${expected.url}`, `  received ${received.url}`);
	}
	const expectedBody = tryDecodeJson(expected.body);
	const receivedBody = tryDecodeJson(received.body);
	const body =
		expectedBody.ok && receivedBody.ok
			? valueDiffs(expectedBody.value, receivedBody.value).map((line) => `  ${line}`)
			: expected.body === received.body
				? []
				: [`  expected ${safeText(expected.body)}, received ${safeText(received.body)}`];
	if (body.length > 0) lines.push("body:", ...body);
	return lines;
}

/**
 * Selects an unconsumed interaction for replay.
 * - `any`: finds the first unconsumed matching interaction anywhere in the cassette.
 * - `strict`: only checks the next unconsumed interaction in recording order.
 */
export function selectReplayInteraction(
	interactions: ReadonlyArray<{ request: RequestSnapshot }>,
	incoming: RequestSnapshot,
	match: RequestMatcher,
	used: ReadonlySet<number>,
	policy: "any" | "strict" = "any",
): { matched: true; index: number } | { matched: false; detail: string } {
	let firstUnused: RequestSnapshot | undefined;
	for (let index = 0; index < interactions.length; index++) {
		if (used.has(index)) continue;
		const interaction = interactions[index];
		if (!interaction) continue;
		firstUnused ??= interaction.request;
		if (policy === "strict") {
			if (match(incoming, interaction.request)) return { matched: true, index };
			break;
		}
		if (match(incoming, interaction.request)) return { matched: true, index };
	}
	if (firstUnused === undefined) {
		return { matched: false, detail: `all ${interactions.length} recorded interactions have already been consumed` };
	}
	return { matched: false, detail: requestDiff(firstUnused, incoming).join("\n") };
}
