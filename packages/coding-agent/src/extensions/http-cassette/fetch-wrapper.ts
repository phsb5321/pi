/**
 * `typeof fetch` wrapper supporting `record`, `replay`, `auto`, and `passthrough` modes.
 */

import { existsSync } from "node:fs";
import { CassetteNotFoundError, CassetteWriter, cassettePath, readCassette } from "./cassette.ts";
import { defaultRequestMatcher, selectReplayInteraction, snapshotRequest } from "./matching.ts";
import { redactRequestSnapshot, redactResponseSnapshot } from "./redact.ts";
import type {
	CassetteFetchOptions,
	RecordedInteraction,
	RequestMatcher,
	RequestSnapshot,
	ResponseSnapshot,
} from "./types.ts";

/** Error thrown when replay cannot match an incoming request to an unconsumed recorded interaction. */
export class CassetteMismatchError extends Error {
	readonly incoming: RequestSnapshot;
	readonly expected?: RequestSnapshot;
	constructor(message: string, incoming: RequestSnapshot, expected?: RequestSnapshot) {
		super(message);
		this.name = "CassetteMismatchError";
		this.incoming = incoming;
		this.expected = expected;
	}
}

function bodylessStatus(status: number): boolean {
	return status === 204 || status === 205 || status === 304;
}

function responseToSnapshot(res: Response, bytes: ArrayBuffer, durationMs: number): ResponseSnapshot {
	const headers: Record<string, string> = {};
	for (const [key, value] of res.headers.entries()) headers[key.toLowerCase()] = value;
	// Store non-body-bearing responses with empty body and rebuild them as null-body Responses on replay.
	if (res.status === 204 || res.status === 205 || res.status === 304) {
		return { status: res.status, statusText: res.statusText, headers, body: "", durationMs };
	}
	const contentType = res.headers.get("content-type");
	let isText =
		contentType !== null &&
		(/^text\//i.test(contentType) ||
			/\+json/i.test(contentType) ||
			/\+xml/i.test(contentType) ||
			/^(application\/(json|javascript|graphql|sql|x-www-form-urlencoded|xml|yaml)|image\/svg\+xml)/i.test(
				contentType,
			));
	if (contentType === null) {
		try {
			const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			isText = !decoded.includes("\u0000");
		} catch {
			isText = false;
		}
	}
	return {
		status: res.status,
		statusText: res.statusText,
		headers,
		body: isText ? new TextDecoder().decode(bytes) : Buffer.from(bytes).toString("base64"),
		...(isText ? {} : { bodyEncoding: "base64" as const }),
		durationMs: Math.round(durationMs),
	};
}

function responseFromSnapshot(snapshot: ResponseSnapshot, method: string): Response {
	const body =
		method === "HEAD" || bodylessStatus(snapshot.status)
			? null
			: snapshot.bodyEncoding === "base64"
				? Buffer.from(snapshot.body, "base64")
				: snapshot.body;
	return new Response(body, {
		status: snapshot.status,
		statusText: snapshot.statusText,
		headers: snapshot.headers,
	});
}

function resolveAutoMode(filePath: string): "record" | "replay" {
	if (process.env.CI && process.env.CI !== "false" && process.env.CI !== "0") return "replay";
	return existsSync(filePath) ? "replay" : "record";
}

/**
 * Creates a `fetch`-compatible function backed by an on-disk HTTP cassette.
 * Default mode is `"passthrough"` (pure no-op wrapper).
 */
export function createCassetteFetch(options: CassetteFetchOptions): typeof fetch {
	const name = options.cassetteName ?? options.name ?? "default";
	const requestedMode = options.mode ?? "passthrough";
	const redactOptions = options.redact ?? {};
	const matcher: RequestMatcher = options.match ?? defaultRequestMatcher;
	const fetchImpl: typeof fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
	const filePath = cassettePath(name, options.directory);
	// Validate name immediately (throws on path traversal) and resolve auto mode from disk presence.
	const mode = requestedMode === "auto" ? resolveAutoMode(filePath) : requestedMode;

	if (mode === "passthrough") {
		return async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
			fetchImpl(input, init);
	}

	if (mode === "record") {
		const writer = new CassetteWriter(filePath, undefined, options.metadata, name);
		return async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
			const incomingRaw = await snapshotRequest(input, init);
			const incoming = redactRequestSnapshot(incomingRaw, redactOptions);
			const started = performance.now();
			const upstream = await fetchImpl(input, init);
			const bytes = await upstream.arrayBuffer();
			const durationMs = performance.now() - started;
			const responseRaw = responseToSnapshot(upstream, bytes, durationMs);
			const interaction: RecordedInteraction = {
				transport: "http",
				request: incoming,
				response: redactResponseSnapshot(responseRaw, redactOptions),
			};
			await writer.append(interaction);
			// Return the unredacted upstream bytes/headers to the live caller.
			return responseFromSnapshot(responseRaw, incoming.method);
		};
	}

	// Replay mode: load cassette lazily once and share the used-index set across concurrent calls.
	let loaded: Promise<ReadonlyArray<RecordedInteraction>> | undefined;
	const used = new Set<number>();
	let claimChain: Promise<unknown> = Promise.resolve();
	const loadInteractions = (): Promise<ReadonlyArray<RecordedInteraction>> => {
		loaded ??= readCassette(filePath).then((cassette) => cassette.interactions);
		return loaded;
	};

	return async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
		const incomingRaw = await snapshotRequest(input, init);
		// Match against the redacted representation recorded in the cassette so auth headers/keys align.
		const incoming = redactRequestSnapshot(incomingRaw, redactOptions);
		let interactions: ReadonlyArray<RecordedInteraction>;
		try {
			interactions = await loadInteractions();
		} catch (error) {
			if (error instanceof CassetteNotFoundError) {
				throw new CassetteMismatchError(
					`Cassette "${name}" not found at ${filePath} (incoming request: ${incoming.method} ${incoming.url})`,
					incoming,
				);
			}
			throw error;
		}

		const claim = async (): Promise<RecordedInteraction> => {
			const selected = selectReplayInteraction(interactions, incoming, matcher, used, options.replayMatch ?? "any");
			if (!selected.matched) {
				const expected = interactions.find((_, index) => !used.has(index))?.request;
				throw new CassetteMismatchError(
					`Fixture "${name}" does not match the current request (${incoming.method} ${incoming.url}).\n` +
						`Expected next unconsumed: ${expected ? `${expected.method} ${expected.url}` : "<none remaining>"}\n` +
						`Detail:\n${selected.detail}`,
					incoming,
					expected,
				);
			}
			used.add(selected.index);
			return interactions[selected.index] as RecordedInteraction;
		};

		const pending = claimChain.then(claim, claim);
		claimChain = pending.then(
			() => undefined,
			() => undefined,
		);
		const claimed = await pending;
		if (options.simulateDelay && claimed.response.durationMs && claimed.response.durationMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, claimed.response.durationMs));
		}
		return responseFromSnapshot(claimed.response, incoming.method);
	};
}
