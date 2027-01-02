// work-discipline-rules: append GUIDELINES to promptGuidelines on before_agent_start (idempotent).
import type { ExtensionAPI } from "../../core/extensions/types.ts";

export const GUIDELINES: string[] = [
	"Before saying a task is done, run a check that verifies the change and report its actual result.",
	"Read a file before editing it, and base each edit on that read rather than on memory.",
	"Batch independent read-only calls into one turn; run calls that depend on each other in sequence.",
	"After a repeated failure, state 2-3 competing hypotheses before the next edit, then test the one that separates them.",
	"Do not re-run the same failing command unchanged; change one variable or switch hypothesis first.",
	"Commit, push, or skip hooks only when the user explicitly asks for it.",
];

export function registerRules(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		try {
			if (pi.getFlag("work-discipline-rules") !== true) return undefined;
			const opts = (event as { systemPromptOptions?: { promptGuidelines?: string[] } }).systemPromptOptions;
			if (!opts || typeof opts !== "object") return undefined;
			if (!Array.isArray(opts.promptGuidelines)) {
				opts.promptGuidelines = [...GUIDELINES];
			} else {
				for (const g of GUIDELINES) {
					if (!opts.promptGuidelines.includes(g)) opts.promptGuidelines.push(g);
				}
			}
		} catch {
			// never throw from a prompt hook
		}
		return undefined;
	});
}
