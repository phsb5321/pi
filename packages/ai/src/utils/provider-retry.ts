import type { AssistantMessage, ProviderResponse } from "../types.ts";
import { headersToRecord } from "./headers.ts";
import { classifyProviderError } from "./retry.ts";

const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

interface ProviderRetryOptions {
	/** Required for adapters that distinguish provider-specific plan limits from throttles. */
	provider?: string;
	maxRetries?: number;
	maxRetryDelayMs?: number;
	signal?: AbortSignal;
	/** HTTP statuses that fail at once although the default policy would retry them. */
	noRetryStatuses?: readonly number[];
	/**
	 * Called for each attempt that failed with an HTTP status, before the retry decision. SDKs reject non-2xx
	 * responses, so this is the only place their status and headers reach the caller's `onResponse`.
	 */
	onErrorResponse?: (response: ProviderResponse) => void | Promise<void>;
}

interface ProviderError extends Error {
	status: number | undefined;
	headers: Headers | undefined;
}

function isProviderError(error: unknown): error is ProviderError {
	if (!(error instanceof Error) || !("status" in error) || !("headers" in error)) return false;
	return (
		(error.status === undefined || typeof error.status === "number") &&
		(error.headers === undefined || error.headers instanceof Headers)
	);
}

/** Both SDKs expose structured fields separately from the bounded diagnostic text. Keep only the reason. */
function terminalError(error: unknown, provider?: string): AssistantMessage["terminalError"] {
	if (!(error instanceof Error)) return;
	if ("status" in error) {
		if (error.status === 401) return "authentication";
		if (error.status === 403) return "authorization";
	}
	const code = "code" in error ? error.code : undefined;
	const type = "type" in error ? error.type : undefined;
	if (code == null && type == null) return;
	const disposition = classifyProviderError(
		JSON.stringify({
			code: typeof code === "string" || typeof code === "number" ? code : undefined,
			type: typeof type === "string" ? type : undefined,
		}),
		provider,
	);
	if (disposition.kind === "terminal") return disposition.reason;
}

/** Apply terminal failures first, then the pinned OpenAI/Anthropic SDK retry policy. */
function isRetryableProviderError(error: ProviderError, provider?: string): boolean {
	if (terminalError(error, provider)) return false;
	// Classify untruncated fields, not only the bounded diagnostic text. HTML gateway pages carry
	// status prose ("billing 403") that is not structured provider evidence.
	const html = /<!doctype\s+html\b|<html(?=[\s>])/i.test(error.message);
	if (!html && classifyProviderError(error.message, provider).kind === "terminal") return false;
	const fields = error as { body?: unknown; error?: unknown; $response?: { body?: unknown } };
	const rawBody =
		typeof fields.body === "string"
			? fields.body
			: fields.error && typeof fields.error === "object"
				? JSON.stringify(fields.error)
				: typeof fields.$response?.body === "string"
					? fields.$response.body
					: undefined;
	if (rawBody && !/<!doctype\s+html\b|<html(?=[\s>])/i.test(rawBody)) {
		if (classifyProviderError(rawBody, provider).kind === "terminal") return false;
	}
	const shouldRetry = error.headers?.get("x-should-retry");
	if (shouldRetry === "true") return true;
	if (shouldRetry === "false") return false;

	if (error.status === undefined) return true;
	return (
		error.status === 408 ||
		error.status === 409 ||
		error.status === 429 ||
		(typeof error.status === "number" && error.status >= 500)
	);
}

function validateServerRetryDelayMs(
	delayMs: number,
	maxRetryDelayMs: number | undefined,
	providerErrorMessage: string,
): number {
	const maxDelayMs = maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (maxDelayMs > 0 && delayMs > maxDelayMs) {
		throw new Error(
			`Server requested ${Math.ceil(delayMs / 1000)}s retry delay (max: ${Math.ceil(maxDelayMs / 1000)}s). ${providerErrorMessage}`,
		);
	}
	return delayMs;
}

function getRetryDelayMs(error: ProviderError, retryIndex: number, maxRetryDelayMs: number | undefined): number {
	const retryAfterMs = error.headers?.get("retry-after-ms");
	if (retryAfterMs) {
		const value = Number.parseFloat(retryAfterMs);
		if (Number.isFinite(value)) return validateServerRetryDelayMs(value, maxRetryDelayMs, error.message);
	}

	const retryAfter = error.headers?.get("retry-after");
	if (retryAfter) {
		const seconds = Number.parseFloat(retryAfter);
		const delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
		if (Number.isFinite(delayMs)) return validateServerRetryDelayMs(delayMs, maxRetryDelayMs, error.message);
	}

	const exponentialDelay = Math.min(0.5 * 2 ** retryIndex, 8) * 1000;
	return exponentialDelay * (1 - Math.random() * 0.25);
}

/**
 * Gateway queue bounce: the Throttler stamps its queue-wait timeout 503 with
 * `x-anthropic-throttle-queue-timeout: 1` and a `Retry-After` drain estimate.
 * Such a response means "queued, not failed" and must not spend the retry budget.
 */
export function readGatewayQueueBounce(error: unknown): { gatewayQueued: boolean; retryAfterMs?: number } {
	if (!(error instanceof Error) || !("headers" in error) || !(error.headers instanceof Headers)) {
		return { gatewayQueued: false };
	}
	const gatewayQueued = error.headers.get("x-anthropic-throttle-queue-timeout") === "1";
	return { gatewayQueued, retryAfterMs: getServerRetryAfterMs(error.headers) };
}

/**
 * Copy what a failed response said about waiting onto the message. The session reads both fields before
 * it retries, so every client that turns an error into a message calls this. The error must carry the
 * response `headers`: the OpenAI and Anthropic SDK errors do, and our own HTTP errors add them.
 */
export function recordServerWait(output: AssistantMessage, error: unknown): void {
	const reason = terminalError(error, output.provider);
	if (reason) output.terminalError = reason;
	const bounce = readGatewayQueueBounce(error);
	if (bounce.gatewayQueued) output.gatewayQueued = true;
	if (bounce.retryAfterMs !== undefined) output.retryAfterMs = bounce.retryAfterMs;
}

/** Server-named delay from `retry-after-ms` or `retry-after`, or undefined when absent or unparseable. */
export function getServerRetryAfterMs(headers: Headers): number | undefined {
	const retryAfterMs = Number.parseFloat(headers.get("retry-after-ms") ?? "");
	if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return retryAfterMs;
	const retryAfter = headers.get("retry-after");
	if (!retryAfter) return undefined;
	const seconds = Number.parseFloat(retryAfter);
	const delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
	return Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : undefined;
}

function createAbortError(): Error {
	const error = new Error("Request aborted");
	error.name = "AbortError";
	return error;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(createAbortError());
			return;
		}

		const onAbort = () => {
			clearTimeout(timeout);
			reject(createAbortError());
		};
		const timeout = setTimeout(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Reproduce the retry behavior used by the OpenAI and Anthropic SDKs while making
 * their backoff sleep interruptible. Their built-in retry timers ignore the
 * request AbortSignal, so callers must invoke the SDK with `maxRetries: 0` and
 * wrap the request with this helper. Provider-requested delays above
 * `maxRetryDelayMs` fail immediately (60 seconds by default); set it to zero to
 * disable the limit.
 */
export async function retryProviderRequest<T>(
	request: () => Promise<T>,
	options: ProviderRetryOptions = {},
): Promise<T> {
	const maxRetries = options.maxRetries ?? 0;
	let retriesRemaining = maxRetries;

	for (;;) {
		try {
			// Each retry is a fresh SDK request, so X-Stainless-Retry-Count remains zero.
			return await request();
		} catch (error) {
			if (options.signal?.aborted) throw createAbortError();
			if (isProviderError(error) && error.status !== undefined) {
				const headers = error.headers ? headersToRecord(error.headers) : {};
				await options.onErrorResponse?.({ status: error.status, headers });
			}
			if (retriesRemaining <= 0 || !isProviderError(error) || !isRetryableProviderError(error, options.provider))
				throw error;
			if (error.status !== undefined && options.noRetryStatuses?.includes(error.status)) throw error;

			const retryIndex = maxRetries - retriesRemaining;
			retriesRemaining--;
			await abortableSleep(getRetryDelayMs(error, retryIndex, options.maxRetryDelayMs), options.signal);
		}
	}
}
