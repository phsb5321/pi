/**
 * Secret redaction for request/response snapshots, URLs, headers, JSON bodies, and SSE streams.
 * Ported from OpenCode's `redaction/redactor.ts` with SSE `data:` line redaction added.
 */

import { SECRET_PATTERNS } from "./secrets.ts";
import type { BodyEncoding, RedactOptions, RequestSnapshot, ResponseSnapshot } from "./types.ts";

/** Marker OpenCode writes in place of redacted values. */
export const REDACTED = "[REDACTED]";

/** Headers that are always redacted (case-insensitive) if present in the allowed header set. */
export const DEFAULT_REDACT_HEADERS: ReadonlyArray<string> = [
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"x-api-key",
	"api-key",
	"x-auth-token",
	"anthropic-api-key",
	"x-goog-api-key",
	"aws-session-token",
	"x-amz-security-token",
	"sec-websocket-protocol",
];

/** Query parameters that are always redacted (case-insensitive). */
export const DEFAULT_REDACT_QUERY: ReadonlyArray<string> = [
	"access_token",
	"refresh_token",
	"id_token",
	"api-key",
	"api_key",
	"apikey",
	"code",
	"key",
	"signature",
	"sig",
	"token",
	"password",
	"secret",
	"x-amz-credential",
	"x-amz-security-token",
	"x-amz-signature",
];

/** Request headers kept by default (all others are dropped unless explicitly allowed). */
export const DEFAULT_REQUEST_HEADERS: ReadonlyArray<string> = ["content-type", "accept", "openai-beta"];

/** Response headers kept by default. */
export const DEFAULT_RESPONSE_HEADERS: ReadonlyArray<string> = ["content-type"];

/** JSON keys that are always redacted recursively, compared after stripping non-alphanumerics. */
export const DEFAULT_REDACT_JSON_FIELDS: ReadonlyArray<string> = [
	"access_token",
	"refresh_token",
	"id_token",
	"api_key",
	"apikey",
	"client_secret",
	"password",
	"private_key",
	"secret",
	"token",
	"authorization",
];

const normalizeField = (field: string): string => field.replace(/[^a-z0-9]/gi, "").toLowerCase();

function lowerSet(values: ReadonlyArray<string> | undefined, defaults: ReadonlyArray<string>): Set<string> {
	return new Set([...defaults, ...(values ?? [])].map((value) => value.toLowerCase()));
}

/** Redacts userinfo and sensitive query parameters in a URL, then applies an optional transform. */
export function redactUrl(
	raw: string,
	query: ReadonlyArray<string> = DEFAULT_REDACT_QUERY,
	transform?: (url: string) => string,
): string {
	if (!URL.canParse(raw)) return transform?.(raw) ?? raw;
	const url = new URL(raw);
	if (url.username) url.username = REDACTED;
	if (url.password) url.password = REDACTED;
	const redacted = lowerSet(query, DEFAULT_REDACT_QUERY);
	for (const key of url.searchParams.keys()) {
		if (redacted.has(key.toLowerCase())) url.searchParams.set(key, REDACTED);
	}
	return transform?.(scrubSecretPatterns(url.toString())) ?? scrubSecretPatterns(url.toString());
}

/**
 * Filters headers to the allowlist, lowercases header names, sorts them, and replaces
 * sensitive values with `REDACTED`.
 */
export function redactHeaders(
	headers: Record<string, string>,
	allow: ReadonlyArray<string>,
	redact: ReadonlyArray<string> = DEFAULT_REDACT_HEADERS,
): Record<string, string> {
	const allowed = new Set(allow.map((name) => name.toLowerCase()));
	const redacted = lowerSet(redact, DEFAULT_REDACT_HEADERS);
	const entries = Object.entries(headers)
		.map(([name, value]) => [name.toLowerCase(), value] as const)
		.filter(([name]) => allowed.has(name))
		.map(([name, value]) => [name, redacted.has(name) ? REDACTED : value] as const);
	return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}

function redactJsonValue(value: unknown, fields: ReadonlySet<string>): { value: unknown; changed: boolean } {
	if (Array.isArray(value)) {
		const items = value.map((item) => redactJsonValue(item, fields));
		return { value: items.map((item) => item.value), changed: items.some((item) => item.changed) };
	}
	if (!value || typeof value !== "object") return { value, changed: false };
	let changed = false;
	const entries = Object.entries(value).map(([key, child]) => {
		if (fields.has(normalizeField(key))) {
			if (child !== REDACTED) changed = true;
			return [key, REDACTED] as const;
		}
		const redacted = redactJsonValue(child, fields);
		if (redacted.changed) changed = true;
		return [key, redacted.value] as const;
	});
	return { value: Object.fromEntries(entries), changed };
}

function tryParseJson(text: string): { parsed: true; value: unknown } | { parsed: false } {
	try {
		return { parsed: true, value: JSON.parse(text) };
	} catch {
		return { parsed: false };
	}
}

function redactJsonText(text: string, fields: ReadonlySet<string>): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
	const result = tryParseJson(text);
	if (!result.parsed) return text;
	const redacted = redactJsonValue(result.value, fields);
	return redacted.changed ? JSON.stringify(redacted.value) : text;
}

/**
 * Redacts a body: JSON objects/arrays have sensitive fields redacted recursively;
 * SSE bodies have every `data:` JSON payload redacted while keeping `event:`/`id:`/comment lines intact.
 */
export function redactBodyText(value: string, extraFields?: ReadonlyArray<string>): string {
	if (!value) return value;
	const fields = new Set([...DEFAULT_REDACT_JSON_FIELDS, ...(extraFields ?? [])].map(normalizeField));
	if (!/^data:/m.test(value)) return redactJsonText(value, fields);

	const lines = value.split(/(\r?\n)/);
	let changed = false;
	for (let i = 0; i < lines.length; i += 2) {
		const line = lines[i];
		if (!line.startsWith("data:")) continue;
		const afterColon = line.slice(5);
		const payload = afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon;
		if (!payload.trim()) continue;
		const next = redactJsonText(payload, fields);
		if (next !== payload) {
			lines[i] = `data: ${next}`;
			changed = true;
		}
	}
	return changed ? lines.join("") : value;
}

/** Redacts a full request snapshot (method preserved, headers/URL/body redacted). */
function scrubSecretPatterns(text: string): string {
	let result = text;
	for (const { pattern } of SECRET_PATTERNS)
		result = result.replace(
			new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`),
			REDACTED,
		);
	return result;
}

function applyBodyRedact(body: string, encoding: BodyEncoding | undefined, options: RedactOptions): string {
	if (encoding === "base64") return body;
	const redacted = scrubSecretPatterns(redactBodyText(body, options.jsonFields));
	return options.body ? options.body(redacted) : redacted;
}

export function redactRequestSnapshot(snapshot: RequestSnapshot, options: RedactOptions = {}): RequestSnapshot {
	const allow = [...DEFAULT_REQUEST_HEADERS, ...(options.allowRequestHeaders ?? []), ...(options.headers ?? [])];
	const body = applyBodyRedact(snapshot.body, snapshot.bodyEncoding, options);
	return {
		...snapshot,
		method: snapshot.method.toUpperCase(),
		url: redactUrl(snapshot.url, options.queryParameters, options.url),
		headers: redactHeaders(snapshot.headers, allow, options.headers),
		body,
	};
}

/** Redacts a full response snapshot (status preserved, headers/body redacted). */
export function redactResponseSnapshot(snapshot: ResponseSnapshot, options: RedactOptions = {}): ResponseSnapshot {
	const allow = [...DEFAULT_RESPONSE_HEADERS, ...(options.allowResponseHeaders ?? []), ...(options.headers ?? [])];
	const body = applyBodyRedact(snapshot.body, snapshot.bodyEncoding, options);
	return {
		...snapshot,
		headers: redactHeaders(snapshot.headers, allow, options.headers),
		body,
	};
}
