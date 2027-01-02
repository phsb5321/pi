// The reviewer's verdict: the shapes it may return and the parser that accepts only those.

export type GoalVerdictKind = "done" | "continue" | "blocked" | "paused" | "wait";

export interface GoalVerdict {
	verdict: GoalVerdictKind;
	reason: string;
	/** Only carried by a "continue" verdict, when the reviewer named the next step. */
	next_step?: string;
}

export interface ParseVerdictOptions {
	/** Accept "paused", which is offered only when the user spoke this round. */
	allowPaused?: boolean;
	/** Accept "wait", which is offered only when background work may still report. */
	allowWait?: boolean;
}

const ALWAYS_ALLOWED: readonly string[] = ["done", "continue", "blocked"];

/**
 * Reads the reviewer's JSON verdict out of its reply, or returns null when the reply is not one of
 * the allowed verdicts. Garbage never becomes "done".
 */
export function parseGoalVerdict(text: string, options: ParseVerdictOptions = {}): GoalVerdict | null {
	const json = extractJsonObject(stripCodeFences(text));
	if (json === null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return null;
	}
	// Reviewer output is wire input: nothing about its fields is guaranteed. The text starts at a "{",
	// so a successful parse is an object; only the fields below still need checking.
	const candidate = parsed as { verdict?: unknown; reason?: unknown; next_step?: unknown };
	const verdict = candidate.verdict;
	if (typeof verdict !== "string" || !isAllowed(verdict, options)) return null;
	const reason = candidate.reason;
	if (typeof reason !== "string" || reason.trim() === "") return null;
	const nextStep = candidate.next_step;
	if (verdict === "continue" && typeof nextStep === "string" && nextStep.trim() !== "") {
		return { verdict, reason, next_step: nextStep };
	}
	return { verdict, reason };
}

function isAllowed(verdict: string, options: ParseVerdictOptions): verdict is GoalVerdictKind {
	if (ALWAYS_ALLOWED.includes(verdict)) return true;
	if (verdict === "paused") return options.allowPaused === true;
	if (verdict === "wait") return options.allowWait === true;
	return false;
}

function stripCodeFences(text: string): string {
	return text.replace(/```[a-zA-Z]*\n?/g, "").replace(/```/g, "");
}

// The first complete object, counting braces outside strings, so a "}" inside a reason does not end it.
function extractJsonObject(text: string): string | null {
	const start = text.indexOf("{");
	if (start === -1) return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index++) {
		const character = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') inString = true;
		else if (character === "{") depth++;
		else if (character === "}") {
			depth--;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	return null;
}
