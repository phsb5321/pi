import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent, LaneStatusEvent, LaneStatusEventResult } from "../../src/index.ts";
import type { StatusIndicator } from "../../src/modes/interactive/components/status-indicator.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, getAssistantTexts, getUserTexts, type Harness, type HarnessOptions } from "./harness.ts";

const MINUTE = 60_000;
const LIMIT = 60 * MINUTE;
const seats: Harness[] = [];

function failed(errorMessage: string, retryAfterMs?: number) {
	return { ...fauxAssistantMessage("", { stopReason: "error", errorMessage }), retryAfterMs };
}

async function seat(options: HarnessOptions = {}, mode: "tui" | "rpc" | "json" | "print" = "tui") {
	const h = await createHarness(options);
	seats.push(h);
	await h.session.bindExtensions({ mode });
	return h;
}

function withStatus(answer: (event: LaneStatusEvent) => LaneStatusEventResult | undefined): HarnessOptions {
	return {
		extensionFactories: [
			(pi) => {
				pi.on("lane_status", answer);
			},
		],
	};
}

async function start(h: Harness) {
	const turn = h.session.prompt("original");
	await vi.advanceTimersByTimeAsync(0);
	expect(h.session.isRetrying).toBe(true);
	expect(h.eventsOfType("agent_end")[0].willRetry).toBe(true);
	return { turn };
}

beforeEach(() => {
	vi.stubEnv("PI_LANE_WAIT", "1");
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(async () => {
	for (const h of seats.splice(0)) {
		await h.session.abort();
		h.cleanup();
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("lane wait", () => {
	it.each([undefined, "0", "true"])("preserves the normal retry, transcript and events with flag %s", async (flag) => {
		vi.stubEnv("PI_LANE_WAIT", flag);
		const check = vi.fn(() => ({ accepting: false }));
		const h = await seat({ ...withStatus(check), settings: { retry: { maxRetries: 1, maxAgentDelayMs: 10 } } });
		h.setResponses([failed("503 unavailable", LIMIT * 2), fauxAssistantMessage("done")]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(10);
		await turn;
		expect(check).not.toHaveBeenCalled();
		expect(h.eventsOfType("lane_wait")).toEqual([]);
		expect(h.eventsOfType("auto_retry_start")).toEqual([
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 10, errorMessage: "503 unavailable" },
		]);
		expect(getUserTexts(h)).toEqual(["original"]);
		expect(getAssistantTexts(h)).toEqual(["done"]);
		expect(h.faux.state.callCount).toBe(2);
	});

	it.each(["json", "print"] as const)("never parks in %s mode", async (mode) => {
		const check = vi.fn(() => ({ accepting: false }));
		const h = await seat(withStatus(check), mode);
		h.setResponses([failed("quota exceeded", LIMIT)]);
		await h.session.prompt("original");
		expect(check).not.toHaveBeenCalled();
		expect(h.eventsOfType("agent_end")[0].willRetry).toBe(false);
		expect(h.faux.state.callCount).toBe(1);
	});

	it("respects disabled retry even when a handler would block the lane", async () => {
		const check = vi.fn(() => ({ accepting: false }));
		const h = await seat({ ...withStatus(check), settings: { retry: { enabled: false } } });
		h.setResponses([failed("503", LIMIT)]);
		await h.session.prompt("original");
		expect(check).not.toHaveBeenCalled();
		expect(h.eventsOfType("agent_end")[0].willRetry).toBe(false);
	});

	it("waits exactly one hour in RPC without retrying early or changing the model", async () => {
		const h = await seat({}, "rpc");
		const selected = h.session.model;
		h.setResponses([failed("quota exceeded", LIMIT), fauxAssistantMessage("served")]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(LIMIT - 1);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.isIdle).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await turn;
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(h.eventsOfType("lane_wait_end")).toHaveLength(1);
		expect(h.session.model).toBe(selected);
		expect(getAssistantTexts(h)).toEqual(["served"]);
		expect(h.session.isRetrying).toBe(false);
	});

	it.each(["provider", "handler"])("stops on a %s reset over one hour and persists the time", async (source) => {
		const reset = Date.now() + LIMIT + 1;
		const h = await seat(source === "handler" ? withStatus(() => ({ accepting: false, retryAt: reset })) : {});
		h.setResponses([failed("503 quota", source === "provider" ? LIMIT + 1 : undefined)]);
		await h.session.prompt("original");
		expect(h.eventsOfType("agent_end")[0].willRetry).toBe(false);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.messages.at(-1)).toMatchObject({
			errorMessage: expect.stringContaining(new Date(reset).toLocaleString("en-GB", { hour12: false })),
		});
	});

	it.each([
		{ first: LIMIT - MINUTE, second: 2 * MINUTE },
		{ first: LIMIT, second: undefined },
	])("never renews the one-hour allowance after a failed probe at $first ms", async ({ first, second }) => {
		const h = await seat();
		h.setResponses([failed("503", first), failed("503", second), fauxAssistantMessage("late")]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(LIMIT);
		await turn;
		expect(h.faux.state.callCount).toBe(2);
		expect(h.eventsOfType("agent_end").map((e) => e.willRetry)).toEqual([true, false]);
		expect(h.session.messages.at(-1)).toMatchObject({ errorMessage: expect.stringContaining("1 hour") });
	});

	it("keeps the original deadline while the lane stays blocked", async () => {
		const h = await seat(withStatus(() => ({ accepting: false })));
		h.setResponses([failed("quota exceeded")]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(LIMIT);
		await turn;
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("lane_wait")).toHaveLength(1);
		expect(h.eventsOfType("lane_wait_end")[0].errorMessage).toContain("1 hour");
	});

	it("updates the status only when the reset changes and stops on a later reset beyond the limit", async () => {
		let retryAt = Date.now() + 5 * MINUTE;
		const h = await seat(withStatus(() => ({ accepting: false, retryAt })));
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		h.setResponses([failed("429", MINUTE)]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(MINUTE);
		const first = retryAt;
		retryAt += MINUTE;
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(h.eventsOfType("lane_wait").map((e) => e.until)).toEqual([first, retryAt]);
		retryAt += LIMIT;
		await vi.advanceTimersByTimeAsync(MINUTE);
		await turn;
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("lane_wait_end")[0].errorMessage).toContain(
			new Date(retryAt).toLocaleString("en-GB", { hour12: false }),
		);
	});

	it("honors the last valid answer and does not treat silence as reopening", async () => {
		let status: boolean | undefined = false;
		const h = await seat({
			extensionFactories: [
				(pi) => {
					pi.on("lane_status", () => (status === false ? { accepting: true } : undefined));
					pi.on("lane_status", () => (status === undefined ? undefined : { accepting: status }));
					pi.on("lane_status", () => ({ accepting: true, retryAt: Number.NaN }));
				},
			],
		});
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		h.setResponses([failed("quota exceeded", 5 * MINUTE), fauxAssistantMessage("ok")]);
		const { turn } = await start(h);
		expect(h.eventsOfType("lane_wait")[0].blocked).toBe(true);
		status = undefined;
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(h.faux.state.callCount).toBe(1);
		status = true;
		await vi.advanceTimersByTimeAsync(45_000);
		await turn;
		expect(h.faux.state.callCount).toBe(2);
	});

	it("wakes on a model change even during the first admission check", async () => {
		const entered = Promise.withResolvers<void>();
		const h = await seat({
			models: [{ id: "one" }, { id: "two" }],
			extensionFactories: [
				(pi) => {
					pi.on("lane_status", () => {
						entered.resolve();
						return new Promise<never>(() => {});
					});
				},
			],
		});
		h.setResponses([
			failed("quota exceeded", LIMIT),
			(_ctx, _options, _state, model) => fauxAssistantMessage(model.id),
		]);
		const turn = h.session.prompt("original");
		await entered.promise;
		await h.session.setModel(h.models[1]);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.faux.state.callCount).toBe(2);
		await turn;
		expect(getAssistantTexts(h)).toEqual(["two"]);
		expect(h.eventsOfType("lane_wait")).toHaveLength(0);
	});

	it("falls back to the provider time when the admission check never answers", async () => {
		const h = await seat({
			extensionFactories: [
				(pi) => {
					pi.on("lane_status", () => new Promise<never>(() => {}));
				},
			],
		});
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		h.setResponses([failed("quota exceeded", 2 * MINUTE), fauxAssistantMessage("ok")]);
		const turn = h.session.prompt("original");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(h.eventsOfType("lane_wait")).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2 * MINUTE - 5_001);
		expect(h.faux.state.callCount).toBe(1);
		await vi.advanceTimersByTimeAsync(22_501);
		await turn;
		expect(getAssistantTexts(h)).toEqual(["ok"]);
	});

	it("does not treat an untimed quota or a client error as a lane outage", async () => {
		const h = await seat(withStatus(() => undefined));
		const messages = [
			"insufficient_quota",
			"401 auth failed",
			"400 request id 15001",
			"400 messages.512.content.0: unexpected tool_use_id",
			"400 Invalid 'input[530].call_id': string too long",
			"Error: 400 max_tokens must be at least 512",
		];
		for (const message of messages) {
			h.setResponses([failed(message)]);
			await h.session.prompt("original");
		}
		expect(h.faux.state.callCount).toBe(messages.length);
		expect(h.eventsOfType("lane_wait")).toEqual([]);
	});

	it("leaves overflow to compaction even if a handler would block and a time is present", async () => {
		const check = vi.fn(() => ({ accepting: false }));
		const h = await seat({
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("lane_status", check);
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		h.setResponses([
			failed("prompt is too long: 213462 tokens > 200000 maximum", LIMIT),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("x".repeat(5000));
		expect(check).not.toHaveBeenCalled();
		expect(h.eventsOfType("compaction_start")[0].reason).toBe("overflow");
		expect(h.faux.state.callCount).toBe(2);
	});

	it("keeps stamped queue bounces on the separate queue budget", async () => {
		const check = vi.fn(() => ({ accepting: false }));
		const h = await seat(withStatus(check));
		h.setResponses([{ ...failed("503", 3 * MINUTE), gatewayQueued: true }, fauxAssistantMessage("ok")]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(4 * MINUTE);
		await turn;
		expect(check).not.toHaveBeenCalled();
		expect(h.eventsOfType("queue_wait_start")).toHaveLength(1);
	});

	it("takes the short ordinary retry first and never replenishes retries between probes", async () => {
		const h = await seat({ settings: { retry: { maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 50 } } });
		vi.spyOn(Math, "random").mockReturnValue(0);
		h.setResponses([
			failed("503", 50),
			...Array.from({ length: 6 }, () => failed("503")),
			fauxAssistantMessage("ok"),
		]);
		const { turn } = await start(h);
		for (const [index, gap] of [50, ...[1, 2, 4, 8, 10, 10].map((v) => v * MINUTE)].entries()) {
			await vi.advanceTimersByTimeAsync(gap - 1);
			expect(h.faux.state.callCount).toBe(index + 1);
			await vi.advanceTimersByTimeAsync(1);
		}
		await turn;
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(1);
		expect(h.eventsOfType("lane_wait")).toHaveLength(6);
		expect(h.session.retryAttempt).toBe(0);
		expect(getAssistantTexts(h)).toEqual(["ok"]);
	});

	it.each([
		"501",
		"599",
		"ECONNREFUSED",
		"ENOTFOUND",
		"EAI_AGAIN",
		"ENETUNREACH",
		"EHOSTUNREACH",
		"UND_ERR_CONNECT_TIMEOUT",
	])("backs off on %s without a hint", async (code) => {
		const h = await seat({ settings: { retry: { maxRetries: 0 } } });
		h.setResponses([failed(code), fauxAssistantMessage("ok")]);
		const { turn } = await start(h);
		await vi.advanceTimersByTimeAsync(MINUTE - 1);
		expect(h.faux.state.callCount).toBe(1);
		await vi.advanceTimersByTimeAsync(45_001);
		await turn;
		expect(h.faux.state.callCount).toBe(2);
	});

	it("tries an accepting pool once after a minute, then respects the original model reset", async () => {
		const check = vi.fn(() => ({ accepting: true }));
		const h = await seat(withStatus(check));
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const reset = Date.now() + 15 * MINUTE;
		h.setResponses([
			failed("You have hit your ChatGPT usage limit. Try again in ~15 min."),
			failed("503", MINUTE),
			fauxAssistantMessage("done"),
		]);
		const { turn } = await start(h);
		expect(check).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "lane_status",
				provider: h.getModel().provider,
				model: h.getModel().id,
				baseUrl: h.getModel().baseUrl,
				retryAt: reset,
				errorMessage: expect.stringContaining("usage limit"),
			}),
			expect.anything(),
		);
		await vi.advanceTimersByTimeAsync(MINUTE - 1);
		expect(h.faux.state.callCount).toBe(1);
		await vi.advanceTimersByTimeAsync(45_001);
		expect(h.faux.state.callCount).toBe(2);
		await vi.advanceTimersByTimeAsync(reset - Date.now() - 1);
		expect(h.faux.state.callCount).toBe(2);
		await vi.advanceTimersByTimeAsync(45_001);
		await turn;
		expect(h.eventsOfType("auto_retry_start")).toEqual([]);
		expect(h.eventsOfType("lane_wait")).toHaveLength(2);
	});

	it("queues new input, then uses a person's new selection without another wait", async () => {
		const h = await seat({ models: [{ id: "one" }, { id: "two" }] });
		const before = Date.now();
		h.setResponses([
			failed("quota exceeded", LIMIT),
			(_ctx, _options, _state, model) => fauxAssistantMessage(model.id),
		]);
		const { turn } = await start(h);
		await h.session.prompt("more", { streamingBehavior: "steer" });
		expect(h.session.getSteeringMessages()).toEqual(["more"]);
		await h.session.setModel(h.models[0]);
		expect(h.faux.state.callCount).toBe(1);
		await h.session.setModel(h.models[1]);
		await turn;
		expect(Date.now()).toBe(before);
		expect(getAssistantTexts(h)).toEqual(["two"]);
		expect(getUserTexts(h)).toEqual(["original", "more"]);
		expect(h.faux.state.callCount).toBe(2);
	});

	it.each([
		{ mode: "tui", checking: false },
		{ mode: "rpc", checking: false },
		{ mode: "tui", checking: true },
		{ mode: "rpc", checking: true },
	] as const)(
		"a $mode command awaiting idle cancels a lane wait, but a host observer does not (checking admission: $checking)",
		async ({ mode, checking }) => {
			const beforeSettle = vi.fn();
			const control = vi.fn();
			const check = vi.fn(() => new Promise<never>(() => {}));
			const h = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("agent_before_settle", beforeSettle);
						if (checking) pi.on("lane_status", check);
						pi.registerCommand("new-model", {
							handler: async (_args, ctx) => {
								await ctx.waitForIdle();
								control(ctx.isIdle());
							},
						});
					},
				],
			});
			seats.push(h);
			const interrupt = vi.fn(() => void h.session.abort());
			const unused = async () => {
				throw new Error("Unexpected session change");
			};
			await h.session.bindExtensions({
				mode,
				abortHandler: mode === "tui" ? interrupt : undefined,
				commandContextActions: {
					waitForIdle: () => h.session.waitForIdle(),
					newSession: unused,
					fork: unused,
					navigateTree: unused,
					switchSession: unused,
					reload: unused,
				},
			});
			h.setResponses([failed("quota exceeded", 15 * MINUTE), fauxAssistantMessage("unexpected retry")]);
			const turn = h.session.prompt("original");
			await vi.advanceTimersByTimeAsync(0);
			expect(check).toHaveBeenCalledTimes(checking ? 1 : 0);
			const host = h.session.waitForIdle();
			await vi.advanceTimersByTimeAsync(1000);
			expect(h.session.isIdle).toBe(false);
			expect(h.session.isRetrying).toBe(!checking);
			const command = h.session.prompt("/new-model");
			await vi.advanceTimersByTimeAsync(999);
			expect(control).toHaveBeenCalledWith(true);
			await Promise.all([command, turn, host]);
			expect(interrupt).toHaveBeenCalledTimes(mode === "tui" ? 1 : 0);
			expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
			expect(beforeSettle).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(LIMIT);
			expect(h.faux.state.callCount).toBe(1);
		},
	);

	it("keeps the static indicator and aborts the whole turn on Escape, including a pending poll", async () => {
		initTheme("dark");
		const beforeSettle = vi.fn();
		let checks = 0;
		const h = await seat({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", beforeSettle);
					pi.on("lane_status", async () => (++checks < 3 ? { accepting: false } : new Promise<never>(() => {})));
				},
			],
		});
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		h.setResponses([failed("quota exceeded")]);
		const { turn } = await start(h);
		const editor = { onAction: vi.fn(), onEscape: () => {}, getText: () => "draft", setText: vi.fn() };
		const show = vi.fn<(indicator: StatusIndicator) => void>();
		const requestRender = vi.fn();
		const mode = Object.assign(Object.create(InteractiveMode.prototype) as object, {
			isInitialized: true,
			runtimeHost: { session: h.session },
			defaultEditor: editor,
			editor,
			ui: { requestRender },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			showStatusIndicator: show,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: vi.fn(),
		}) as unknown as { setupKeyHandlers(): void; handleEvent(event: AgentSessionEvent): Promise<void> };
		mode.setupKeyHandlers();
		await mode.handleEvent(h.eventsOfType("lane_wait")[0]);
		const indicator = show.mock.calls[0][0];
		expect(indicator.renderInBorder(160)).toMatch(/Waiting for lane until .*\d\d:\d\d/);
		requestRender.mockClear();
		await vi.advanceTimersByTimeAsync(68_000);
		expect(checks).toBe(3);
		expect(requestRender).not.toHaveBeenCalled();
		expect(h.eventsOfType("lane_wait")).toHaveLength(1);
		await h.session.prompt("queued", { streamingBehavior: "followUp" });
		editor.onEscape();
		await turn;
		expect(editor.setText).toHaveBeenCalledWith("queued\n\ndraft");
		expect(h.eventsOfType("agent_settled")[0].aborted).toBe(true);
		expect(beforeSettle).not.toHaveBeenCalled();
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.isIdle).toBe(true);
		indicator.dispose();
	});

	it("spreads 50 seats over the first 45 seconds after a 15-minute outage", async () => {
		const opened = Date.now() + 15 * MINUTE;
		const resumed: number[] = [];
		const checks: number[][] = [];
		for (let i = 0; i < 50; i++) {
			const times: number[] = [];
			checks.push(times);
			const h = await seat(
				withStatus(() => {
					times.push(Date.now());
					return { accepting: Date.now() >= opened };
				}),
			);
			h.setResponses([
				failed("503"),
				() => {
					resumed.push(Date.now() - opened);
					return fauxAssistantMessage("done");
				},
			]);
		}
		let phase = 0;
		vi.spyOn(Math, "random").mockImplementation(() => {
			phase = (phase + 17) % 101;
			return phase / 101;
		});
		const turns = seats.map((h) => h.session.prompt("original"));
		await vi.advanceTimersByTimeAsync(15 * MINUTE - 1);
		expect(seats.every((h) => h.faux.state.callCount === 1)).toBe(true);
		await vi.advanceTimersByTimeAsync(45_001);
		await Promise.all(turns);
		expect(resumed).toHaveLength(50);
		expect(Math.max(...resumed)).toBeLessThanOrEqual(45_000);
		expect(Math.min(...resumed)).toBeGreaterThanOrEqual(0);
		expect(new Set(resumed.map((ms) => Math.floor(ms / 1000))).size).toBeGreaterThan(20);
		for (const times of checks) {
			expect(times[1] - times[0]).toBeLessThanOrEqual(45_000);
			expect(times.slice(2).every((at, i) => at - times[i + 1] === 45_000)).toBe(true);
		}
		for (const h of seats) {
			expect(h.faux.state.callCount).toBe(2);
			expect(h.eventsOfType("auto_retry_start")).toEqual([]);
			expect(h.eventsOfType("lane_wait")).toHaveLength(1);
		}
	}, 60_000);
});
