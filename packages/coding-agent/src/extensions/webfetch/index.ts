/**
 * Opt-in `webfetch` extension (OpenCode-style web page fetching).
 *
 * Registers a `webfetch` tool with `defaultActive: false` so it is never active unless
 * explicitly enabled (`--tools webfetch`, `defaultTools`, or `setActiveTools()`).
 *
 * Security:
 * - Only http: and https: URLs are allowed.
 * - localhost and private/loopback/link-local/reserved IPs are blocked on the URL hostname
 *   and on every DNS A/AAAA record (protects against simple DNS rebinding).
 * - Redirects are followed manually (at most 5) and every hop is re-validated.
 * - Response size (5 MB byte cap, 50,000 char model cap) and timeout (default 20s, max 60s) are bounded.
 */

import { createWebFetchExtension } from "./fetch.ts";

export { createWebFetchExtension } from "./fetch.ts";
export { htmlToMarkdown, htmlToText, sanitizeHtml } from "./html.ts";
export { assertSafeUrlShape, isPrivateOrReservedIp, validateWebFetchUrl } from "./ssrf.ts";
export type { ValidatedTarget, WebFetchDetails, WebFetchFormat, WebFetchOptions } from "./types.ts";

export default createWebFetchExtension();
