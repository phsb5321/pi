// scope-nudge: when model finishes with deferral phrases, send it back once per session.
import type { AgentBeforeSettleEvent, ExtensionAPI } from "../../core/extensions/types.ts";

export const NAME = "scope-nudge";

export const NUDGE = [
	"Before this is finished: you named things above that you left open or did not change. Check each one against the rules, documents, tests and other places that use what you changed in this repository.",
	"1. Where a document, rule or test in this repository already decides what that thing means after your change, it belongs to this request: make that change now and run the checks, also when only one page or file was named.",
	"2. Where an ordinary choice is not pinned down by a document, settle it the sensible way, as you settled the rest of the task, and keep your change limited to what the request and those rules need. Do not change unrelated code.",
	"3. Leave an item open only when a fact or a choice that the repository does not answer is genuinely missing. Do not invent new features and do not touch unrelated files.",
	"When you end again, say briefly what you changed and quote the sentence in the document or rule that decided it, or name the exact missing fact you still need.",
].join("\n");

// All 7 deferral regexes ported verbatim from scope-nudge.ts.
export const DEFER: RegExp[] = [
	/\bfor (?:you|the owner|the maintainer) to (?:decide|choose|confirm)\b/i,
	/\b(?:I\s+)?left (?:this|that|it)\s+(?:alone|unchanged|as[- ]is)\b/i,
	/\b(?:because|since|as) (?:nothing|no rule|no document) (?:in (?:this |the )?(?:repository|documents?|rules)\s*)?decides\b/i,
	/\b(?:decision is missing|missing decision|decisions are missing)\b/i,
	/\bawaiting (?:your|the owner'?s) (?:decision|confirmation|choice)\b/i,
	/\bup to you (?:to decide|whether|to choose)\b/i,
	/\bI (?:did not|didn't) (?:change|touch|update)\b[^\n.]{1,90}\bbecause (?:the request|you) only\b/i,
];

export function defers(text: string): boolean {
	return DEFER.some((re) => re.test(text));
}

function plainText(c: unknown): string {
	if (typeof c === "string") return c;
	return (Array.isArray(c) ? c : [])
		.flatMap((x: unknown) => {
			const item = x as { type?: string; text?: string };
			return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
		})
		.join("\n");
}

export function registerScopeNudge(pi: ExtensionAPI): void {
	let broken = false;
	let alreadyFired = false;

	pi.on("session_start", () => {
		alreadyFired = false;
		broken = false;
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (broken) return undefined;
		try {
			if (pi.getFlag("scope-nudge") !== true) return undefined;
			const settleEvent = event as AgentBeforeSettleEvent;
			if (settleEvent.continue || settleEvent.outcome !== "completed") return undefined;
			if (alreadyFired) return undefined;
			const branch: unknown[] =
				(ctx as { sessionManager?: { getBranch?: () => unknown[] } }).sessionManager?.getBranch?.() ?? [];
			const alreadyInBranch = branch.some(
				(e) =>
					(e as { type?: string; customType?: string }).type === "custom_message" &&
					(e as { customType?: string }).customType === NAME,
			);
			if (alreadyInBranch) return undefined;
			let last = "";
			for (let i = branch.length - 1; i >= 0; i--) {
				const e = branch[i] as { type?: string; message?: { role?: string; content?: unknown } };
				if (e?.type === "message" && e?.message?.role === "assistant") {
					last = plainText(e.message.content);
					break;
				}
			}
			if (!last || !defers(last)) return undefined;
			alreadyFired = true;
			return {
				entries: [
					...settleEvent.entries,
					{ type: "custom_message" as const, customType: NAME, content: NUDGE, display: false },
				],
				continue: true,
			};
		} catch {
			broken = true;
			return undefined;
		}
	});
}
