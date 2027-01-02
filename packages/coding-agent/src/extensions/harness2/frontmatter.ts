// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Minimal YAML-ish frontmatter helpers for the Harness² port (arXiv:2610.14224).
// No external YAML dependency; only flat `key: value` scalars are supported.

export interface ParsedFrontmatter {
	/** Flat key -> value pairs from between the leading `---` fence and its closing `---`. */
	frontmatter: Record<string, string>;
	/** Text after the closing fence (original string unchanged when hasFrontmatter is false). */
	body: string;
	/** Whether a complete `--- ... ---` block was found at the very start of the text. */
	hasFrontmatter: boolean;
}

/** Parse a flat YAML frontmatter block at the start of a markdown file. */
export function parseFrontmatter(text: string): ParsedFrontmatter {
	const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	if (lines[0]?.trim() !== "---") {
		return { frontmatter: {}, body: text, hasFrontmatter: false };
	}
	let closeIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		const t = lines[i].trim();
		if (t === "---" || t === "...") {
			closeIdx = i;
			break;
		}
	}
	if (closeIdx === -1) {
		return { frontmatter: {}, body: text, hasFrontmatter: false };
	}
	const frontmatter: Record<string, string> = {};
	for (const raw of lines.slice(1, closeIdx)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		frontmatter[key] = unquoteScalar(line.slice(colon + 1).trim());
	}
	return { frontmatter, body: lines.slice(closeIdx + 1).join("\n"), hasFrontmatter: true };
}

/** Serialize flat string/number fields as a frontmatter block followed by the body. */
export function serializeFrontmatter(fields: Record<string, string | number>, body: string): string {
	const lines = Object.entries(fields).map(([k, v]) => `${k}: ${quoteScalar(String(v))}`);
	const cleanBody = body.replace(/\r\n/g, "\n").replace(/^\n+|\s+$/g, "");
	return `---\n${lines.join("\n")}\n---\n\n${cleanBody}\n`;
}

function unquoteScalar(value: string): string {
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		try {
			return JSON.parse(value) as string;
		} catch {
			return value.slice(1, -1);
		}
	}
	if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
		return value.slice(1, -1).replace(/''/g, "'");
	}
	return value;
}

function quoteScalar(value: string): string {
	const singleLine = value.replace(/[\r\n]+/g, " ").trim();
	if (singleLine === "") return '""';
	if (/^[\w][\w ./()'+-]*$/.test(singleLine) && !singleLine.includes(": ") && !singleLine.endsWith(":")) {
		return singleLine;
	}
	return JSON.stringify(singleLine);
}

/** Strip NUL/control chars (keep tab/newline), collapse CR/LF, and trim. */
export function cleanText(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
		.trim();
}
