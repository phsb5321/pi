/**
 * Fetch orchestration: bounded body reading, manual redirects, timeouts, and formatting.
 */

import { Type } from "typebox";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { htmlToMarkdown, htmlToText } from "./html.ts";
import { checkRedirectTarget, validateWebFetchUrl } from "./ssrf.ts";
import type { WebFetchDetails, WebFetchFormat, WebFetchOptions } from "./types.ts";

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_TIMEOUT_SECONDS = 20;
const DEFAULT_MAX_TIMEOUT_SECONDS = 60;
const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; OpenCode-WebFetch/1.0; +https://opencode.ai)";

interface ToolParams {
	url: string;
	format?: WebFetchFormat;
	timeout?: number;
}

interface ResolvedConfig {
	maxBytes: number;
	maxChars: number;
	defaultTimeoutSec: number;
	maxTimeoutSec: number;
	userAgent: string;
}

interface RunContext {
	options: WebFetchOptions;
	config: ResolvedConfig;
	params: ToolParams;
	format: WebFetchFormat;
	signal?: AbortSignal;
}

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
	details: WebFetchDetails;
};

const parametersSchema = Type.Object({
	url: Type.String({ description: "HTTP or HTTPS URL to fetch (http:// or https://)." }),
	format: Type.Optional(
		Type.Union([Type.Literal("markdown"), Type.Literal("text"), Type.Literal("html")], {
			description: 'Output format: "markdown" (default), "text", or raw "html".',
		}),
	),
	timeout: Type.Optional(Type.Number({ description: "Request timeout in seconds (default 20, maximum 60)." })),
});

function errorResult(
	message: string,
	details: Partial<WebFetchDetails> & { url: string; format: WebFetchFormat },
): ToolResult {
	return {
		content: [{ type: "text" as const, text: message }],
		isError: true,
		details: details as WebFetchDetails,
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function positiveOr(value: number | undefined, fallback: number): number {
	return value && value > 0 ? value : fallback;
}

function resolveConfig(options: WebFetchOptions): ResolvedConfig {
	const maxTimeoutSec = positiveOr(options.maxTimeoutSeconds, DEFAULT_MAX_TIMEOUT_SECONDS);
	const timeoutOption = positiveOr(options.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS);
	return {
		maxBytes: Math.floor(positiveOr(options.maxBytes, DEFAULT_MAX_BYTES)),
		maxChars: Math.floor(positiveOr(options.maxChars, DEFAULT_MAX_CHARS)),
		defaultTimeoutSec: Math.min(timeoutOption, maxTimeoutSec),
		maxTimeoutSec,
		userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
	};
}

function resolveTimeoutMs(params: ToolParams, config: ResolvedConfig): number {
	const requested =
		typeof params.timeout === "number" && Number.isFinite(params.timeout) && params.timeout > 0
			? params.timeout
			: config.defaultTimeoutSec;
	return Math.min(requested, config.maxTimeoutSec) * 1000;
}

/** Reads at most maxBytes from a response body stream, cancelling the reader once exceeded. */
async function readResponseBody(
	response: Response,
	maxBytes: number,
): Promise<{ text: string; truncated: boolean; bytes: number }> {
	if (response.body) {
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		let truncated = false;
		try {
			while (total < maxBytes) {
				const { done, value } = await reader.read();
				if (done || !value) break;
				const remaining = maxBytes - total;
				const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
				chunks.push(slice);
				total += slice.byteLength;
				if (value.byteLength >= remaining) {
					// Stop at exact cap without an extra read.
					truncated = true;
					break;
				}
			}
		} finally {
			try {
				await reader.cancel();
			} catch {
				// Ignore cancel errors on already-finished bodies.
			}
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return { text: new TextDecoder().decode(merged), truncated, bytes: total };
	}

	const text = await response.text();
	const encoded = new TextEncoder().encode(text);
	if (encoded.byteLength > maxBytes) {
		return {
			text: new TextDecoder().decode(encoded.subarray(0, maxBytes)),
			truncated: true,
			bytes: maxBytes,
		};
	}
	return { text, truncated: false, bytes: encoded.byteLength };
}

function convertBody(text: string, contentType: string, format: WebFetchFormat, url: string): string {
	const isHtml =
		/html/i.test(contentType) || (!contentType && (/^\s*<!doctype html/i.test(text) || /^\s*<html\b/i.test(text)));
	if (format === "html" || !isHtml) return text;
	return format === "markdown" ? htmlToMarkdown(text, url) : htmlToText(text);
}

function withTruncationNotes(output: string, bodyTruncated: boolean, originalLength: number, config: ResolvedConfig) {
	const truncatedChars = originalLength > config.maxChars;
	const visible = truncatedChars ? output.slice(0, config.maxChars) : output;
	const notes: string[] = [];
	if (bodyTruncated) notes.push(`[Response truncated: exceeded maximum size of ${config.maxBytes} bytes]`);
	if (truncatedChars) {
		notes.push(`[Content truncated: showing ${config.maxChars} of ${originalLength} characters]`);
	}
	const suffix = notes.length > 0 ? `\n\n${notes.join("\n")}` : "";
	return { text: visible + suffix, truncated: bodyTruncated || truncatedChars };
}

async function performFetch(currentUrl: URL, ctx: RunContext, signal: AbortSignal): Promise<Response> {
	return (ctx.options.fetch ?? globalThis.fetch)(currentUrl.toString(), {
		method: "GET",
		redirect: "manual",
		signal,
		headers: {
			accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
			"user-agent": ctx.config.userAgent,
			...ctx.options.headers,
		},
	});
}

async function finishResponse(
	response: Response,
	currentUrl: URL,
	redirects: number,
	ctx: RunContext,
): Promise<ToolResult> {
	const { params, config } = ctx;
	const format = ctx.format;
	const contentType = response.headers.get("content-type") ?? "";
	if (response.status >= 400) {
		const body = await readResponseBody(response, Math.min(config.maxBytes, 64 * 1024));
		const snippet = body.text.replace(/\s+/g, " ").trim().slice(0, 2000);
		return errorResult(
			`webfetch HTTP error: ${response.status} ${response.statusText} for ${currentUrl.toString()}${snippet ? `\n${snippet}` : ""}`,
			{ url: params.url, finalUrl: currentUrl.toString(), status: response.status, contentType, format, redirects },
		);
	}

	const body = await readResponseBody(response, config.maxBytes);
	const converted = convertBody(body.text, contentType, format, currentUrl.toString());
	const output = withTruncationNotes(converted, body.truncated, converted.length, config);
	return {
		content: [{ type: "text" as const, text: output.text }],
		details: {
			url: params.url,
			finalUrl: currentUrl.toString(),
			status: response.status,
			contentType,
			format,
			bytes: body.bytes,
			truncated: output.truncated,
			redirects,
		},
	};
}

function handleHopFailure(
	hop: Awaited<ReturnType<typeof checkRedirectTarget>>,
	currentUrl: URL,
	redirects: number,
	ctx: RunContext,
): ToolResult | undefined {
	const base = { url: ctx.params.url, format: ctx.format, redirects };
	if (hop.kind === "too-many") {
		return errorResult(`webfetch failed: too many redirects (limit ${hop.maxRedirects})`, {
			...base,
			finalUrl: currentUrl.toString(),
		});
	}
	if (hop.kind === "blocked") {
		return errorResult(`webfetch redirect blocked: ${hop.message}`, { ...base, finalUrl: hop.nextRaw });
	}
	return undefined;
}

async function followLoop(initialUrl: URL, ctx: RunContext, controller: AbortController): Promise<ToolResult> {
	let currentUrl = initialUrl;
	let redirects = 0;
	while (true) {
		const response = await performFetch(currentUrl, ctx, controller.signal);
		const hop = await checkRedirectTarget(response, currentUrl, redirects, ctx.options.lookup);
		if (hop.kind === "follow") {
			currentUrl = hop.nextUrl;
			redirects++;
			continue;
		}
		const failure = handleHopFailure(hop, currentUrl, redirects, ctx);
		if (failure) {
			if (hop.kind === "too-many") failure.details.status = response.status;
			return failure;
		}
		return finishResponse(response, currentUrl, redirects, ctx);
	}
}

async function executeWebFetch(ctx: RunContext): Promise<ToolResult> {
	let initialUrl: URL;
	try {
		initialUrl = (await validateWebFetchUrl(ctx.params.url, ctx.options.lookup)).url;
	} catch (error) {
		return errorResult(`webfetch blocked: ${errorMessage(error)}`, { url: ctx.params.url, format: ctx.format });
	}

	const timeoutMs = resolveTimeoutMs(ctx.params, ctx.config);
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const signal = ctx.signal;
	const onExternalAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", onExternalAbort, { once: true });
	}

	try {
		return await followLoop(initialUrl, ctx, controller);
	} catch (error) {
		if (timedOut) {
			return errorResult(`webfetch timed out after ${timeoutMs / 1000}s fetching ${ctx.params.url}`, {
				url: ctx.params.url,
				format: ctx.format,
			});
		}
		if (signal?.aborted) {
			return errorResult(`webfetch aborted: ${ctx.params.url}`, { url: ctx.params.url, format: ctx.format });
		}
		return errorResult(`webfetch request failed: ${errorMessage(error)}`, {
			url: ctx.params.url,
			format: ctx.format,
		});
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onExternalAbort);
	}
}

/** Creates the opt-in webfetch extension factory. */
export function createWebFetchExtension(options: WebFetchOptions = {}): ExtensionFactory {
	const config = resolveConfig(options);
	return (pi) => {
		pi.on?.("session_before_unload", () => undefined);
		pi.registerTool({
			name: "webfetch",
			label: "Web Fetch",
			description:
				"Fetch a web page over HTTP/HTTPS and return readable markdown (default), plain text, or raw HTML. " +
				"Blocks private/localhost addresses and follows at most 5 redirects.",
			parameters: parametersSchema,
			defaultActive: false,
			async execute(_toolCallId, params, signal) {
				return executeWebFetch({
					options,
					config,
					params: params as ToolParams,
					format: (params as ToolParams).format ?? "markdown",
					signal,
				});
			},
		});
	};
}
