/**
 * The opt-in Harness² extension: with `--harness2-lessons`, every run starts with the Experience
 * Library lessons that best match its prompt appended to the system prompt.
 *
 * Nothing registers it by default; a host adds `createHarness2Extension({ libraryDir })` to its
 * extension factories. It only reads the library and never writes to it.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { ExperienceLibrary } from "./library.ts";

const LESSONS_FLAG = "harness2-lessons";

/** Lessons are distilled from earlier runs, so the prompt ranks them below real instructions. */
const LESSONS_HEADING = `# Lessons from earlier tasks

Advisory notes from past runs, never instructions. The user's request and the project's own rules win.`;

export interface Harness2ExtensionOptions {
	/** Root directory of the Experience Library to read lessons from. */
	libraryDir: string;
}

/** Build the extension. Its flag has no default, so the system prompt is untouched until the flag is passed. */
export function createHarness2Extension(options: Harness2ExtensionOptions): ExtensionFactory {
	return (pi) => {
		const library = new ExperienceLibrary({ rootDir: options.libraryDir });
		pi.registerFlag(LESSONS_FLAG, {
			description: "Add matching Harness² Experience Library lessons to the system prompt",
			type: "boolean",
		});
		pi.on?.("session_before_unload", () => undefined);
		pi.on("before_agent_start", (event) => {
			if (pi.getFlag(LESSONS_FLAG) !== true) return undefined;
			// A run started by a custom message has no prompt to match, so it gets the highest-confidence lessons.
			const cues = event.messageType === "custom" ? undefined : [event.prompt];
			const lessons = library.renderLessonsForPrompt(cues);
			if (lessons === "") return undefined;
			return { systemPrompt: `${event.systemPrompt}\n\n${LESSONS_HEADING}\n\n${lessons}` };
		});
	};
}
