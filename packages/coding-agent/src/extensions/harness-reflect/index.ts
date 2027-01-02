/**
 * Harness² cross-session Experience Reflection built-in extension.
 * Opt-in via --harness-reflect (or options.autoObserve for review-only observation).
 * Default mode is "review": never writes surface files unless a user runs /harness-reflect apply <id>.
 */

import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { runReflectCommand } from "./commands.ts";
import { addLesson, listLessons, renderRelevantLessons } from "./lessons.ts";
import { buildReflectionPrompt, deterministicProposals, parseReflectionResponse } from "./reflector.ts";
import { applyProposal, validateProposal } from "./surface.ts";
import {
	analyzeTranscriptEvents,
	deriveFriction,
	eventsFromSessionBranch,
	type SessionEntryLike,
} from "./transcript.ts";
import type { DiagnosticLesson, FrictionPoint, HarnessComponent, HarnessProposal } from "./types.ts";

export type { FrictionPoint, HarnessComponent, HarnessProposal, DiagnosticLesson };
export { deriveFriction, eventsFromSessionBranch, analyzeTranscriptEvents };
export { appendLedgerEntry, listLedgerEntries, readLedger } from "./ledger.ts";
export { addLesson, listLessons, renderRelevantLessons } from "./lessons.ts";
export { buildReflectionPrompt, deterministicProposals, parseReflectionResponse } from "./reflector.ts";
export { applyProposal, revertEntry, rollbackLast, validateProposal } from "./surface.ts";
export { analyzeTranscriptEvents as analyzeEvents, contrastForTool, diffInputs } from "./transcript.ts";

export interface HarnessReflectExtensionOptions {
	/** Project root override; defaults to ctx.cwd. Tests pass a temp dir. */
	cwd?: string;
	/** Explicit opt-in to automatic observation at agent_settled (still review-only unless mode=auto). */
	autoObserve?: boolean;
	/** Explicit mode override ("review" default; --harness-reflect-mode flag overrides when set to a valid mode). */
	mode?: "review" | "auto";
	minAutoConfidence?: number;
	injectLessonsOnStart?: boolean;
	allowScripts?: boolean;
	/** Optional LLM completion function; never called during automatic agent_settled diagnosis. */
	complete?: (prompt: string) => Promise<string>;
	/** Test/host hook supplying proposals for automatic passes instead of deterministic heuristics. */
	autoProposalsProvider?: (friction: FrictionPoint[]) => HarnessProposal[];
}

export interface RunDiagnosticsOptions {
	cwd?: string;
	allowedSurfaces?: HarnessComponent[];
	complete?: (prompt: string) => Promise<string>;
	llm?: boolean;
}

export interface DiagnosticsRun {
	toolStats: { calls: number; errors: number };
	friction: FrictionPoint[];
	proposals: HarnessProposal[];
	lessons: DiagnosticLesson[];
	usedLlm: boolean;
}

export const DEFAULT_ALLOWED_SURFACES: HarnessComponent[] = [
	"c1_prompt",
	"c2_rules",
	"c3_memory",
	"c4_tool_guidance",
	"c5_subagent",
	"c6_skill",
	"c7_script",
];

/** Only non-code, on-demand or scoped tool-guidance surfaces are ever eligible for auto-apply. */
export const AUTO_APPLY_ALLOWLIST: readonly HarnessComponent[] = ["c6_skill", "c4_tool_guidance"];

/** Run diagnosis on a session branch. Never calls an LLM unless options.llm === true and complete is set. */
export async function runDiagnostics(
	branch: readonly SessionEntryLike[],
	options: RunDiagnosticsOptions = {},
): Promise<DiagnosticsRun> {
	const events = eventsFromSessionBranch(branch);
	const friction = deriveFriction(events);
	const toolStats = {
		calls: events.filter((e) => e.type === "tool_call").length,
		errors: events.filter((e) => e.type === "tool_result" && e.isError).length,
	};
	const cwd = options.cwd ?? process.cwd();
	const lessonsText = renderRelevantLessons(
		cwd,
		friction.map((f) => `${f.toolName ?? ""} ${f.description}`).join(" "),
	);
	if (options.llm && options.complete) {
		try {
			const prompt = buildReflectionPrompt(
				events,
				friction,
				lessonsText,
				options.allowedSurfaces ?? DEFAULT_ALLOWED_SURFACES,
			);
			const raw = await options.complete(prompt);
			const parsed = parseReflectionResponse(raw);
			if (parsed.proposals.length > 0 || parsed.lessons.length > 0) {
				for (const lesson of parsed.lessons) addLesson(cwd, lesson);
				return { toolStats, friction, proposals: parsed.proposals, lessons: parsed.lessons, usedLlm: true };
			}
		} catch {
			// fall back to deterministic diagnosis below
		}
	}
	return {
		toolStats,
		friction,
		proposals: deterministicProposals(friction, events),
		lessons: [],
		usedLlm: false,
	};
}

function frictionSignature(friction: readonly FrictionPoint[]): string {
	return friction
		.map((f) => `${f.type}:${f.toolName ?? ""}`)
		.sort()
		.join("|");
}

interface ReflectController {
	options: HarnessReflectExtensionOptions;
	pending: HarnessProposal[];
	seenFrictionSignatures: Set<string>;
}

function registerReflectCommand(pi: ExtensionAPI, ctrl: ReflectController): void {
	const { options, pending } = ctrl;
	pi.on?.("session_before_unload", () => undefined);
	pi.registerCommand("harness-reflect", {
		description: "Harness² cross-session reflection: [status|review|apply <id>|rollback [id]|lessons|--llm]",
		handler: async (args, ctx) => {
			const cwd = options.cwd ?? ctx.cwd;
			const wantLlm = args.split(/\s+/).includes("--llm");
			const cleanedArgs = args
				.split(/\s+/)
				.filter((t) => t && t !== "--llm")
				.join(" ");
			await runReflectCommand(cleanedArgs, ctx, {
				cwd,
				getBranch: () => ctx.sessionManager.getBranch(),
				pending,
				allowScripts: options.allowScripts ?? false,
				diagnose: () =>
					runDiagnostics(ctx.sessionManager.getBranch(), { cwd, llm: wantLlm, complete: options.complete }),
			});
		},
	});
}

function registerSessionHooks(pi: ExtensionAPI, ctrl: ReflectController): void {
	const { options, seenFrictionSignatures } = ctrl;
	pi.on("session_start", (_event, ctx) => {
		if (options.injectLessonsOnStart !== true) return;
		const lessons = listLessons(options.cwd ?? ctx.cwd);
		if (lessons.length === 0) return;
		const text = lessons.map((l) => `- [${l.cue}] ${l.lesson}`).join("\n");
		pi.sendMessage(
			{
				customType: "harness-reflect-lessons",
				content: `Harness² prior lessons (advisory only):\n${text}`.slice(0, 4000),
				display: false,
			},
			{ triggerTurn: false },
		);
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted) return;
		const flagOn = pi.getFlag("harness-reflect") === true;
		if (!options.autoObserve && !flagOn) return;
		const modeFlag = pi.getFlag("harness-reflect-mode");
		const mode =
			modeFlag === "auto" || modeFlag === "review" ? modeFlag : options.mode === "auto" ? "auto" : "review";
		const cwd = options.cwd ?? ctx.cwd;
		const events = eventsFromSessionBranch(ctx.sessionManager.getBranch());
		const friction = deriveFriction(events);
		if (friction.length === 0) return; // clean session: zero writes, zero entries
		if (mode === "auto" && (flagOn || options.autoObserve === true)) {
			const proposals = options.autoProposalsProvider?.(friction) ?? deterministicProposals(friction, events);
			const minConfidence = options.minAutoConfidence ?? 0.85;
			const allowScripts = options.allowScripts ?? false;
			for (const p of proposals) {
				if (p.confidence < minConfidence || !AUTO_APPLY_ALLOWLIST.includes(p.component)) continue;
				if (!validateProposal(p, cwd, { allowScripts }).valid) continue;
				applyProposal(p, cwd, { allowScripts });
			}
			return;
		}
		if (mode !== "review") return;
		const sig = frictionSignature(friction);
		if (seenFrictionSignatures.has(sig)) return;
		seenFrictionSignatures.add(sig);
		pi.appendEntry("harness-reflect", {
			frictionCount: friction.length,
			topFriction: friction[0]?.type ?? "unknown",
			summary: friction[0]?.description ?? "",
		});
	});
}

export function createHarnessReflectExtension(options: HarnessReflectExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.registerFlag("harness-reflect", {
			description: "Enable Harness² friction diagnostics at turn end",
			type: "boolean",
		});
		pi.registerFlag("harness-reflect-mode", {
			description: "review (default) or auto (auto applies only low-risk validated proposals)",
			type: "string",
		});
		const ctrl: ReflectController = { options, pending: [], seenFrictionSignatures: new Set() };
		registerSessionHooks(pi, ctrl);
		registerReflectCommand(pi, ctrl);
	};
}

export default createHarnessReflectExtension();
