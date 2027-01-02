export type WebFetchFormat = "markdown" | "text" | "html";

export interface WebFetchOptions {
	/** Maximum response body bytes to read before stopping the stream. Default 5 MB. */
	readonly maxBytes?: number;
	/** Maximum characters of converted content returned to the model. Default 50,000. */
	readonly maxChars?: number;
	/** Default timeout in seconds. Default 20 (max 60). */
	readonly timeoutSeconds?: number;
	/** Maximum timeout in seconds. Default 60. */
	readonly maxTimeoutSeconds?: number;
	/** Default User-Agent header value. */
	readonly userAgent?: string;
	/** Optional extra HTTP headers to send with requests. */
	readonly headers?: Record<string, string>;
	/** Injected fetch implementation (tests). Defaults to globalThis.fetch. */
	readonly fetch?: typeof fetch;
	/** Injected DNS lookup returning all A/AAAA addresses (tests). Defaults to dns.promises.lookup. */
	readonly lookup?: (hostname: string) => Promise<readonly (string | { address: string; family?: number })[]>;
}

export interface WebFetchDetails {
	url: string;
	finalUrl?: string;
	status?: number;
	contentType?: string;
	format: WebFetchFormat;
	bytes?: number;
	truncated?: boolean;
	redirects?: number;
}

export interface ValidatedTarget {
	url: URL;
}
