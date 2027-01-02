/** The LSP 3.17 wire shapes Pi uses, plus the URI helpers that go with them. */

import { fileURLToPath, pathToFileURL } from "node:url";

/** Zero-based line and UTF-16 character offset, as LSP defines positions. */
export interface LspPosition {
	line: number;
	character: number;
}

export interface LspRange {
	start: LspPosition;
	end: LspPosition;
}

export interface LspDiagnostic {
	range: LspRange;
	/** 1 error, 2 warning, 3 information, 4 hint. Absent means the server left it to the client. */
	severity?: number;
	code?: string | number;
	source?: string;
	message: string;
}

export interface LspLocation {
	uri: string;
	range: LspRange;
}

export interface LspLocationLink {
	targetUri: string;
	targetRange: LspRange;
	targetSelectionRange?: LspRange;
}

export type LspMarkedString = string | { language: string; value: string };

export interface LspMarkupContent {
	kind: "plaintext" | "markdown";
	value: string;
}

export interface LspHover {
	contents: LspMarkupContent | LspMarkedString | LspMarkedString[];
	range?: LspRange;
}

/** A definition response, in every shape LSP allows for it. */
export type LspDefinition = LspLocation | LspLocation[] | LspLocationLink[] | null;

/** One JSON-RPC 2.0 frame, in either direction. Fields are optional because the kind decides which are set. */
export interface JsonRpcMessage {
	jsonrpc?: string;
	id?: number | string | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export const JSON_RPC_METHOD_NOT_FOUND = -32601;

const SEVERITY_LABELS = ["error", "warning", "info", "hint"] as const;

/** The name of a diagnostic severity. Unknown and missing severities read as `error`, as LSP clients show them. */
export function severityLabel(severity: number | undefined): string {
	return SEVERITY_LABELS[(severity ?? 1) - 1] ?? "error";
}

/** The `file://` URI of an absolute path. */
export function pathToUri(path: string): string {
	return pathToFileURL(path).href;
}

/** The path of a `file://` URI; other URIs come back unchanged, so they can still be shown. */
export function uriToPath(uri: string): string {
	if (!uri.startsWith("file:")) return uri;
	try {
		return fileURLToPath(uri);
	} catch {
		return uri;
	}
}

/**
 * A `file://` URI as `pathToUri` would spell it. Servers percent-encode and drive-letter-case URIs
 * differently from Node, so diagnostics would land under a key no lookup finds without this.
 */
export function normalizeUri(uri: string): string {
	if (!uri.startsWith("file:")) return uri;
	const path = uriToPath(uri);
	return path === uri ? uri : pathToUri(path);
}
