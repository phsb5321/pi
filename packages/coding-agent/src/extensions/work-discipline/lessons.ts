// lessons-after-refusal: inject LESSONS.md workflow instructions and current lessons into system prompt.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "../../core/extensions/types.ts";

const LESSONS_MAX_LINES = 30;
const LESSONS_MAX_BYTES = 65536;
const LESSON_LINE_RE = /^- L\d+ \[[-\d]+\] .+/;

// Wave 9 verbatim lessons-after-refusal instruction text.
export const LESSONS_INSTRUCTION = `This repository keeps a file \`LESSONS.md\`. Its lines were written after work here had been refused. Read it before you start. The same cause comes back in other clothes: go through the lines before you start and again before you end. A line can be out of date; where the request or the repository itself says otherwise, they are right and the line is not. When a line changed what you did, name it in your last message, in a line of its own: USED: L2

When a person or a check refuses your work, repair it first. Then add at most two lines at the end of \`LESSONS.md\`, for the next session in this repository, which knows nothing of today: \`- L<next number> [0] what was missed, as a rule for other work here too; how to see that it applies; where (file, table, place)\`. Name the cause, not this one case: think of the next task that the same cause would spoil. At most 40 words a line, at most 30 lines in the file; when nothing can be learned, add none.`;

export function validateLessonLine(line: string): string[] {
	const errors: string[] = [];
	if (!LESSON_LINE_RE.test(line)) {
		errors.push("Line must match format: - L<n> [<score>] <text>");
	}
	const wordCount = line.split(/\s+/).filter(Boolean).length;
	if (wordCount > 40) {
		errors.push(`Line exceeds 40 words (${wordCount} words)`);
	}
	return errors;
}

export function capLessonsFile(text: string): string {
	const lines = text.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length <= LESSONS_MAX_LINES) return `${lines.join("\n")}\n`;
	return `${lines.slice(lines.length - LESSONS_MAX_LINES).join("\n")}\n`;
}

export function appendLessonLine(existingContent: string, line: string): string {
	const trimmed = existingContent.endsWith("\n") ? existingContent : `${existingContent}\n`;
	return capLessonsFile(`${trimmed + line}\n`);
}

export function formatLessonsSection(existingLessonsText: string | undefined): string {
	let section = LESSONS_INSTRUCTION;
	if (existingLessonsText && existingLessonsText.trim().length > 0) {
		const lines = existingLessonsText
			.split("\n")
			.filter((l) => l.trim().length > 0)
			.slice(0, LESSONS_MAX_LINES)
			// Strip any embedded closing tag to prevent XML breakout.
			.map((l) => l.replace(/<\/project-lessons>/g, ""));
		section += `\n\n<project-lessons>\n${lines.join("\n")}\n</project-lessons>`;
	}
	return section;
}

function readLessonsFile(cwd: string): string | undefined {
	try {
		const path = join(cwd, "LESSONS.md");
		const buf = readFileSync(path);
		const text = buf.slice(0, LESSONS_MAX_BYTES).toString("utf-8");
		return text;
	} catch {
		return undefined;
	}
}

export function registerLessons(pi: ExtensionAPI, cwd: string, graderCaution: boolean): void {
	pi.on("before_agent_start", (event) => {
		try {
			if (pi.getFlag("lessons-after-refusal") !== true) return undefined;
			const opts = (
				event as {
					systemPromptOptions?: { sections?: Record<string, string> };
				}
			).systemPromptOptions;
			if (!opts || typeof opts !== "object") return undefined;
			if (!opts.sections || typeof opts.sections !== "object") {
				opts.sections = {};
			}
			const lessonsText = readLessonsFile(cwd);
			let section = formatLessonsSection(lessonsText);
			if (graderCaution) {
				section +=
					"\n\n(If an external grader checks for tree cleanliness, leave LESSONS.md unstaged or clean up before finishing.)";
			}
			opts.sections.lessons = section;
		} catch {
			// never throw from a prompt hook
		}
		return undefined;
	});

	pi.registerCommand("lessons", {
		description: "View or append a validated lesson to LESSONS.md",
		handler: async (args, ctx) => {
			const trimmedArgs = args.trim();
			if (trimmedArgs.startsWith("add ")) {
				const line = trimmedArgs.slice(4).trim();
				const errors = validateLessonLine(line);
				if (errors.length > 0) {
					ctx.ui.notify(`Invalid lesson line: ${errors.join("; ")}`, "info");
					return;
				}
				const effectiveCwd = ctx.cwd ?? cwd;
				const path = join(effectiveCwd, "LESSONS.md");
				try {
					const { readFileSync: readF, writeFileSync: writeF } = await import("node:fs");
					let existing = "";
					try {
						existing = readF(path, "utf-8");
					} catch {
						// file doesn't exist yet
					}
					const allLines = existing.split("\n").filter((l) => l.trim().length > 0);
					if (allLines.length >= LESSONS_MAX_LINES) {
						ctx.ui.notify("LESSONS.md already at 30-line cap. Remove old entries first.", "info");
						return;
					}
					const updated = appendLessonLine(existing, line);
					writeF(path, updated, "utf-8");
					ctx.ui.notify("Lesson appended.", "info");
				} catch (err) {
					ctx.ui.notify(`Failed to write LESSONS.md: ${String(err)}`, "info");
				}
			} else {
				const effectiveCwd = ctx.cwd ?? cwd;
				const text = readLessonsFile(effectiveCwd);
				if (!text || text.trim().length === 0) {
					ctx.ui.notify("No LESSONS.md found or it is empty.", "info");
				} else {
					ctx.ui.notify(text.slice(0, 2000), "info");
				}
			}
		},
	});
}
