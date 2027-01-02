/** Turning LSP results into the short text the model reads. */

import {
	type LspDefinition,
	type LspDiagnostic,
	type LspHover,
	type LspLocation,
	type LspLocationLink,
	type LspMarkedString,
	severityLabel,
	uriToPath,
} from "./protocol.ts";

/** The diagnostics of one file, as the manager collected them. */
export interface LspFileDiagnostics {
	path: string;
	diagnostics: LspDiagnostic[];
}

export interface FormatDiagnosticsOptions {
	/** Highest severity number to report: 1 errors only, 2 errors and warnings, 4 everything. Default 4. */
	minSeverity?: number;
	/** Default 20. */
	maxPerFile?: number;
	/** Default 50. */
	maxTotal?: number;
}

const DEFAULT_MAX_PER_FILE = 20;
const DEFAULT_MAX_TOTAL = 50;

/**
 * One line per diagnostic, `path:line:col [severity] CODE message`, errors first. Lines and columns
 * are 1-based for display, while LSP counts them from 0. Returns an empty string when nothing is
 * left to report, and ends with a count of what the caps left out.
 */
export function formatDiagnostics(files: LspFileDiagnostics[], options: FormatDiagnosticsOptions = {}): string {
	const minSeverity = options.minSeverity ?? 4;
	const maxPerFile = options.maxPerFile ?? DEFAULT_MAX_PER_FILE;
	const maxTotal = options.maxTotal ?? DEFAULT_MAX_TOTAL;
	const lines: string[] = [];
	let dropped = 0;
	for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
		const kept = file.diagnostics.filter((diagnostic) => (diagnostic.severity ?? 1) <= minSeverity).sort(bySeverity);
		for (const diagnostic of kept.slice(0, maxPerFile)) {
			if (lines.length >= maxTotal) dropped += 1;
			else lines.push(formatDiagnostic(file.path, diagnostic));
		}
		dropped += Math.max(0, kept.length - maxPerFile);
	}
	if (lines.length === 0) return "";
	return dropped === 0 ? lines.join("\n") : `${lines.join("\n")}\n... ${dropped} more not shown`;
}

function bySeverity(a: LspDiagnostic, b: LspDiagnostic): number {
	const severity = (a.severity ?? 1) - (b.severity ?? 1);
	if (severity !== 0) return severity;
	const line = a.range.start.line - b.range.start.line;
	return line !== 0 ? line : a.range.start.character - b.range.start.character;
}

function formatDiagnostic(path: string, diagnostic: LspDiagnostic): string {
	const { line, character } = diagnostic.range.start;
	const code = diagnostic.code === undefined ? "" : `${diagnostic.code} `;
	const message = diagnostic.message.replace(/\s*\n\s*/g, " ").trim();
	return `${path}:${line + 1}:${character + 1} [${severityLabel(diagnostic.severity)}] ${code}${message}`;
}

/** The text of a hover result, in each of the three shapes LSP allows for `contents`. */
export function formatHover(hover: LspHover | null): string {
	if (!hover) return "";
	const contents = hover.contents;
	if (typeof contents === "string") return contents.trim();
	if (Array.isArray(contents)) {
		return contents
			.map((entry) => formatMarkedString(entry))
			.filter((text) => text !== "")
			.join("\n\n");
	}
	// Another wire format with no tag: `MarkupContent` carries `kind`, a `MarkedString` object does not.
	if ("kind" in contents) return contents.value.trim();
	return formatMarkedString(contents);
}

function formatMarkedString(entry: LspMarkedString): string {
	return typeof entry === "string" ? entry.trim() : `\`\`\`${entry.language}\n${entry.value.trim()}\n\`\`\``;
}

/** The targets of a definition result as `path:line:col`, with 1-based lines and columns. */
export function formatDefinition(definition: LspDefinition): string[] {
	return definitionTargets(definition).map(({ uri, range }) => {
		return `${uriToPath(uri)}:${range.start.line + 1}:${range.start.character + 1}`;
	});
}

function definitionTargets(definition: LspDefinition): LspLocation[] {
	if (!definition) return [];
	if (!Array.isArray(definition)) return [definition];
	return definition.map((entry) => (isLocationLink(entry) ? locationOfLink(entry) : entry));
}

/**
 * `Location` and `LocationLink` are told apart by their fields because the server picks between them
 * per request; it is a wire format, not a union this code owns.
 */
function isLocationLink(entry: LspLocation | LspLocationLink): entry is LspLocationLink {
	return "targetUri" in entry;
}

function locationOfLink(link: LspLocationLink): LspLocation {
	return { uri: link.targetUri, range: link.targetSelectionRange ?? link.targetRange };
}
