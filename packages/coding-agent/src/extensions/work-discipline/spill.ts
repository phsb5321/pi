// result-spill: spill oversized tool results to disk; keep head + tail + failure lines in context.
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEvent } from "../../core/extensions/types.ts";

export const SPILL_THRESHOLD_CHARS = 8000;
export const PREVIEW_CHARS = 4000;
// Regex matching failure lines in build/test output (port from result-spill.ts wave 9).
const FAILURE_RE = /^(FAIL|ERROR|FAILED)|not ok |\u2716|\bError\b/;
const FAILURE_LINE_MAX = 200;
const FAILURE_LINES_MAX = 30;

function safeName(id: string): string {
	return id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "call";
}

// Never split a UTF-16 surrogate pair — cut before a high surrogate.
function cutEnd(s: string, n: number): number {
	const c = s.charCodeAt(n - 1);
	return c >= 0xd800 && c <= 0xdbff ? n - 1 : n;
}

// Never start inside a low surrogate.
function tailFrom(s: string, idx: number): number {
	const c = s.charCodeAt(idx);
	return c >= 0xdc00 && c <= 0xdfff ? idx + 1 : idx;
}

function writeSpill(text: string, toolCallId: string, spillDir: string): string | undefined {
	try {
		mkdirSync(spillDir, { recursive: true, mode: 0o700 });
		const name = `${safeName(toolCallId)}-${randomBytes(8).toString("hex")}.txt`;
		const file = join(spillDir, name);
		const fd = openSync(file, "wx", 0o600);
		try {
			writeSync(fd, text);
		} finally {
			closeSync(fd);
		}
		return file;
	} catch {
		return undefined;
	}
}

function extractFailureLines(text: string): { matched: string[]; total: number } {
	const lines = text.split("\n");
	const matched: string[] = [];
	for (const line of lines) {
		if (FAILURE_RE.test(line.trimStart())) {
			matched.push(line.slice(0, FAILURE_LINE_MAX));
		}
	}
	return { matched, total: matched.length };
}

export interface SpillOptions {
	spillThresholdChars: number;
	previewChars: number;
	spillDir: string;
	failingOnly: boolean;
	skipTools: string[];
}

export function defaultSpillOptions(): SpillOptions {
	return {
		spillThresholdChars: SPILL_THRESHOLD_CHARS,
		previewChars: PREVIEW_CHARS,
		spillDir: join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "tool-spill"),
		failingOnly: true,
		skipTools: ["read", "bash"],
	};
}

type Block = { type: string; text?: string; [key: string]: unknown };

export function registerSpill(pi: ExtensionAPI, opts: SpillOptions): void {
	pi.on("tool_result", (event: ToolResultEvent) => {
		try {
			if (pi.getFlag("result-spill") !== true) return undefined;
			if (opts.skipTools.includes(event.toolName)) return undefined;
			if (event.structuredContent !== undefined) return undefined;

			const blocks = (Array.isArray(event.content) ? event.content : []) as Block[];
			const joined = blocks
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("");

			if (joined.startsWith("[result-spill:")) return undefined;
			if (joined.length <= opts.spillThresholdChars) return undefined;

			const file = writeSpill(joined, event.toolCallId, opts.spillDir);
			if (!file) return undefined;

			// Budget head+tail, shrinking when failure lines are added.
			const half = Math.floor(opts.previewChars / 2);
			const headEnd = cutEnd(joined, Math.min(half, joined.length));
			const rawTailStart = Math.max(joined.length - half, headEnd);
			const tailStart = tailFrom(joined, rawTailStart);

			const head = joined.slice(0, headEnd);
			const tail = joined.slice(tailStart);

			const marker =
				`\n[result-spill: original ${joined.length} chars, middle omitted. Full text: ${file}. ` +
				`Use read with offset/limit or grep on that path to see more.]\n`;

			let failureSection = "";
			if (opts.failingOnly) {
				const { matched, total } = extractFailureLines(joined);
				if (matched.length > 0) {
					const shown = matched.slice(0, FAILURE_LINES_MAX);
					const extra = total - shown.length;
					const lines = shown.join("\n") + (extra > 0 ? `\n... (${extra} more failure lines in full file)` : "");
					failureSection = `\n[failure lines]\n${lines}\n[/failure lines]\n`;
				}
			}

			const preview = head + marker + failureSection + tail;
			const others = blocks.filter((b) => b.type !== "text");
			const result: Record<string, unknown> = {
				content: [{ type: "text", text: preview }, ...others],
			};
			if (event.isError === true) result.isError = true;
			return result;
		} catch {
			return undefined;
		}
	});
}
