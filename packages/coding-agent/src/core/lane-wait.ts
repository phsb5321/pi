// One failed model call may need a long wait, not a fresh budget of retries.
import { type AssistantMessage, classifyAssistantError } from "@earendil-works/pi-ai/compat";
import { sleep } from "../utils/sleep.ts";
import type { ExtensionRunner, LaneStatusEvent, LaneStatusEventResult } from "./extensions/index.ts";

const MINUTE = 60_000;
const STEP = 45_000;
const MAX_WAIT = 60 * MINUTE;
const EXPIRED = "Lane still unavailable after 1 hour.";
// Only where a status code stands: "400 messages.512: ..." is a permanent error.
const OUTAGE = /^(?:(?:error|http|status|code)[\s:=(]*)*5\d\d\b/i;
const UNREACHABLE = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT)\b/i;

export type LanePlan =
	| { kind: "resume" }
	| { kind: "stop"; error: string }
	| {
			kind: "wait";
			event: LaneStatusEvent;
			status?: LaneStatusEventResult;
			deadline: number;
			backoff: number;
			probeAt: number;
			triedEarly: boolean;
	  };

function tooLate(reset: number): string {
	return `Lane reopens at ${new Date(reset).toLocaleString("en-GB", { hour12: false })}. Automatic wait is limited to 1 hour.`;
}

// An extension may be checking the same unreachable gateway. Never let it hold Escape or a model change hostage.
async function check(runner: ExtensionRunner, event: LaneStatusEvent, signal: AbortSignal) {
	if (signal.aborted || !runner.hasHandlers("lane_status")) return;
	const cancelled = Promise.withResolvers<undefined>();
	const cancel = () => cancelled.resolve(undefined);
	const timeout = setTimeout(cancel, 5_000);
	signal.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([runner.emitLaneStatus(event), cancelled.promise]);
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", cancel);
	}
}

/** Decide once, before message persistence, so the error and agent_end.willRetry match the actual continuation. */
export async function planLaneWait(
	message: AssistantMessage,
	baseUrl: string,
	runner: ExtensionRunner,
	signal: AbortSignal,
	budget: { kind: "available"; maxDelayMs: number } | { kind: "exhausted" },
	previous?: LanePlan,
): Promise<LanePlan | undefined> {
	const disposition = classifyAssistantError(message);
	if (disposition.kind === "terminal" || message.stopReason !== "error") return;
	const now = Date.now();
	const errorMessage = message.errorMessage ?? "";
	// Codex also reports a reset in its usage-limit message without a Retry-After header.
	const minutes = /\btry again in ~?(\d+) min\b/i.exec(errorMessage);
	const outage = OUTAGE.test(errorMessage) || UNREACHABLE.test(errorMessage);
	if (disposition.kind === "unknown" && !outage) return;
	const hint = message.retryAfterMs ?? 0;
	const waitMs = Number.isFinite(hint) && hint > 0 ? hint : minutes ? Number(minutes[1]) * MINUTE : 0;
	const event: LaneStatusEvent = {
		type: "lane_status",
		provider: message.provider,
		model: message.model,
		baseUrl,
		errorMessage,
		retryAt: waitMs > 0 ? now + waitMs : undefined,
	};
	const status = await check(runner, event, signal);
	if (signal.aborted) return signal.reason === "model_select" ? { kind: "resume" } : undefined;
	const blocked = status?.accepting === false;
	const prior = previous?.kind === "wait" ? previous : undefined;
	const deadline = prior?.deadline ?? now + MAX_WAIT;
	const reset = Math.max(event.retryAt ?? 0, blocked ? (status.retryAt ?? 0) : 0);
	if (reset > deadline) return { kind: "stop", error: tooLate(reset) };
	if (now >= deadline) return { kind: "stop", error: EXPIRED };
	if (!blocked) {
		if (!event.retryAt && !outage) return;
		if (!prior && disposition.kind === "transient" && budget.kind === "available" && waitMs <= budget.maxDelayMs)
			return;
	}

	// One early probe can find another free account in a pool. A second failure must respect the first hint too.
	const retryAt = Math.max(event.retryAt ?? 0, prior?.event.retryAt ?? 0);
	const early = status?.accepting && !prior?.triedEarly && retryAt > now + MINUTE;
	const backoff = Math.min((prior?.backoff ?? MINUTE / 2) * 2, 10 * MINUTE);
	const probeAt = early ? now + MINUTE : retryAt > now ? retryAt : now + backoff;
	return { kind: "wait", event, status, deadline, backoff, probeAt, triedEarly: early || !!prior?.triedEarly };
}

/** Check admission, not the model. Only the caller can resume the interrupted turn. */
export async function waitForLane(
	plan: Extract<LanePlan, { kind: "wait" }>,
	runner: ExtensionRunner,
	signal: AbortSignal,
	show: (until: number, blocked: boolean) => void,
): Promise<string | undefined> {
	const { event, deadline } = plan;
	const phase = Math.floor(Math.random() * STEP);
	let pollAt = Date.now() + phase;
	let probeAt = Math.min(plan.probeAt + phase, deadline);
	let status = plan.status;
	let wasBlocked = false;
	let shown: number | undefined;
	while (!signal.aborted) {
		const now = Date.now();
		const result = status;
		const blocked = result?.accepting === false;
		if (blocked && result.retryAt && result.retryAt > deadline) return tooLate(result.retryAt);
		if (now > deadline || (now === deadline && blocked)) return EXPIRED;
		if (!blocked && (now >= probeAt || (wasBlocked && status?.accepting))) return;
		if (blocked) {
			wasBlocked = true;
			if (result.retryAt) probeAt = Math.min(deadline, Math.max(probeAt, result.retryAt + phase));
		}
		const until = blocked ? (result.retryAt ?? event.retryAt ?? deadline) : probeAt;
		if (shown !== until) {
			show(until, blocked);
			shown = until;
		}
		const wakeAt = blocked ? deadline : probeAt;
		const poll = runner.hasHandlers("lane_status") && pollAt <= wakeAt;
		await sleep(Math.max(0, (poll ? pollAt : wakeAt) - now), signal);
		if (poll) {
			status = await check(runner, event, signal);
			pollAt += STEP * (1 + Math.floor((Date.now() - pollAt) / STEP));
		}
	}
}
