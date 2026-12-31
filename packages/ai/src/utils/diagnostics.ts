import type { JsonObject } from "../types.ts";

export interface DiagnosticErrorInfo {
	name?: string;
	message: string;
	stack?: string;
	code?: string | number;
}

export interface AssistantMessageDiagnostic {
	type: string;
	timestamp: number;
	error?: DiagnosticErrorInfo;
	details?: JsonObject;
}

/** Keep the HTTP status for retry policy, but never print a gateway page or classify text inside it. */
export function summarizeProviderError(message: string): string {
	const page = /<!doctype\s+html\b|<html(?=[\s>])/i.exec(message);
	if (!page) return message;
	// SDKs may prepend a status ("520 ...") or a label ("Azure OpenAI API error (520): 520 ...").
	const prefix = message.slice(0, page.index).trim();
	const status = /^(?:HTTP\s+|[^<>\r\n]+ API error \()?([45]\d\d)\b/i.exec(prefix)?.[1];
	if (prefix && !status && !prefix.endsWith(":")) return message;
	return `${status ? `HTTP ${status}: ` : ""}Provider returned an HTML error page.`;
}

export function formatThrownValue(value: unknown): string {
	if (value instanceof Error) return value.message || value.name;
	if (typeof value === "string") return value;
	return String(value);
}

export function extractDiagnosticError(error: unknown): DiagnosticErrorInfo {
	if (!(error instanceof Error)) return { name: "ThrownValue", message: formatThrownValue(error) };
	const code = (error as Error & { code?: unknown }).code;
	return {
		name: error.name || undefined,
		message: error.message || error.name,
		stack: error.stack,
		code: typeof code === "string" || typeof code === "number" ? code : undefined,
	};
}

export function createAssistantMessageDiagnostic(
	type: string,
	error: unknown,
	details?: JsonObject,
): AssistantMessageDiagnostic {
	return { type, timestamp: Date.now(), error: extractDiagnosticError(error), details };
}

export function appendAssistantMessageDiagnostic<T extends { diagnostics?: AssistantMessageDiagnostic[] }>(
	message: T,
	diagnostic: AssistantMessageDiagnostic,
): void {
	message.diagnostics = [...(message.diagnostics ?? []), diagnostic];
}
