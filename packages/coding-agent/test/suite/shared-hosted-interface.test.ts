/**
 * A hosted seat runs Pi's own interface. Each test drives a real relay in a real terminal.
 *
 * The first test is the reason this exists: a hosted pane used to refuse text typed during a turn and lose it.
 */
import { rmSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mountSharedInterface } from "../../src/core/shared-session-host.ts";
import { endFailedSeat, HostedInterface } from "../../src/modes/shared-host/hosted-interface.ts";
import { buildRelay, harnessClient, type PaneHost, startPaneHost, waitUntil } from "./fixtures/relay-pane.ts";
import { getMessageText, type Harness } from "./harness.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe("hosted seat interface", () => {
	let relay: string;
	let buildDir: string;
	const cleanups: Array<() => void | Promise<void>> = [];
	const interfaces = new Map<string, { ui: HostedInterface; load: () => Promise<void> }>();

	beforeAll(() => {
		({ relay, buildDir } = buildRelay("pi-hosted-interface-"));
	});
	afterAll(() => rmSync(buildDir, { recursive: true, force: true }));
	beforeEach(() => vi.stubEnv("PI_OFFLINE", "1"));
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.unstubAllEnvs();
	});

	async function open(
		clientIds: string[],
		extensionFactories?: Array<(pi: ExtensionAPI) => void>,
	): Promise<PaneHost<Harness>> {
		return startPaneHost<Harness>({
			relay,
			cleanups,
			clients: clientIds.map((clientId) =>
				harnessClient({
					clientId,
					extensionFactories,
					prepare: async (harness, context) => {
						const { session, settingsManager } = harness;
						const ui = new HostedInterface({ spawnHook: context.spawnHook });
						const load = () =>
							ui.adopt(session, {
								cwd: context.cwd,
								agentDir: harness.tempDir,
								modelRuntime: session.modelRuntime,
								settingsManager,
								resourceLoader: session.resourceLoader,
								diagnostics: [],
							});
						await mountSharedInterface(context, session, () => {}, ui, load);
						interfaces.set(clientId, { ui, load });
					},
				}),
			),
		});
	}

	const seat = (host: PaneHost<Harness>, clientId: string): Harness => host.values.get(clientId)!;
	const userTexts = (messages: ReadonlyArray<{ role: string }>): string[] =>
		messages.filter((message) => message.role === "user").map(getMessageText);

	it("queues text typed during a turn and delivers it to the model", async () => {
		const host = await open(["a"]);
		const harness = seat(host, "a");
		const requests: string[][] = [];
		let finishTurn = () => {};
		const turn = new Promise<void>((resolve) => {
			finishTurn = resolve;
		});
		harness.setResponses([
			async (context) => {
				requests.push(userTexts(context.messages));
				await turn;
				return fauxAssistantMessage("first answer");
			},
			(context) => {
				requests.push(userTexts(context.messages));
				return fauxAssistantMessage("second answer");
			},
		]);
		const pane = host.pane(host.grant("a"), 100, 30);

		await pane.waitFor("/ commands");
		await pane.type("start");
		await waitUntil(() => requests.length === 1, "the first request");
		await pane.type("typed during the turn");
		await pane.waitFor("Steering: typed during the turn");
		finishTurn();
		await pane.waitFor("second answer");

		expect(requests).toEqual([["start"], ["start", "typed during the turn"]]);
	});

	it("sends a message that arrives while the seat is still starting", async () => {
		let finishStart = () => {};
		const started = new Promise<void>((resolve) => {
			finishStart = resolve;
		});
		// The extension asks something at start-up, so the seat opens before it has started: only a pane can answer.
		const asks = (pi: ExtensionAPI) =>
			pi.on("session_start", async (_event, ctx) => {
				await ctx.ui.confirm("Trust this folder?", "It is new.");
				await started;
			});
		const host = await open(["a"], [asks]);
		seat(host, "a").setResponses([fauxAssistantMessage("answer to the early message")]);
		const pane = host.pane(host.grant("a"), 120, 30);
		await pane.waitFor("Trust this folder?");
		pane.sendKey("\r");
		await waitUntil(() => !pane.text().includes("Trust this folder?"), "the answer to be taken");
		await pane.type("early message");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(seat(host, "a").faux.state.callCount).toBe(0);
		finishStart();

		await pane.waitFor("answer to the early message");
		expect(userTexts(seat(host, "a").session.messages)).toEqual(["early message"]);
	});

	it("runs a ! command in the seat and never sends it to the model", async () => {
		const host = await open(["a"]);
		const harness = seat(host, "a");
		const pane = host.pane(host.grant("a"), 160, 30);

		await pane.waitFor("/ commands");
		await pane.type('!echo "seat=$PI_SESSION_ID"');
		await pane.waitFor(`seat=${harness.session.sessionId}`);

		expect(userTexts(harness.session.messages)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("leaves the pane on /quit and keeps the seat, its draft and the other seats", async () => {
		const host = await open(["a", "b"]);
		seat(host, "b").setResponses([fauxAssistantMessage("b still answers")]);
		const paneB = host.pane(host.grant("b"), 100, 30);
		await paneB.waitFor("/ commands");
		const first = host.pane(host.grant("a"), 100, 30);
		await first.waitFor("/ commands");
		await first.type("/quit");

		expect(await first.exited).toBe(0);
		expect(first.onAlternateScreen()).toBe(false);

		const second = host.pane(host.grant("a"), 100, 30);
		await second.waitFor("/ commands");
		second.sendKey("a draft nobody sent");
		await second.waitFor("a draft nobody sent");
		second.kill();
		await second.exited;
		const third = host.pane(host.grant("a"), 80, 24);
		await third.waitFor("a draft nobody sent");

		await paneB.type("still there?");
		await paneB.waitFor("b still answers");
	});

	it("starts extensions once, with an interface that shows what they say", async () => {
		const starts: string[] = [];
		const host = await open(
			["a"],
			[
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						starts.push(`${ctx.mode} ui=${ctx.hasUI}`);
						ctx.ui.notify("a notice from an extension", "warning");
						ctx.ui.setStatus("test", "status from an extension");
					});
				},
			],
		);
		const first = host.pane(host.grant("a"), 100, 30);
		await first.waitFor("a notice from an extension");
		await first.waitFor("status from an extension");
		first.kill();
		await first.exited;
		const second = host.pane(host.grant("a"), 100, 30);
		await second.waitFor("status from an extension");

		expect(starts).toEqual(["tui ui=true"]);
	});

	it("says that a hosted seat keeps its session instead of replacing it", async () => {
		const host = await open(["a"]);
		const harness = seat(host, "a");
		const sessionId = harness.session.sessionId;
		const pane = host.pane(host.grant("a"), 120, 30);

		await pane.waitFor("/ commands");
		await pane.type("/new");
		await pane.waitFor("Cannot start a new session here");
		expect(pane.text()).not.toMatch(/hosted seat|shared host/i);

		expect(harness.session.sessionId).toBe(sessionId);
	});

	it("keeps the last screen of an unloaded seat and wakes it on the next key without losing it", async () => {
		const host = await open(["a"]);
		const harness = seat(host, "a");
		const { ui, load } = interfaces.get("a")!;
		harness.setResponses([fauxAssistantMessage("answer before the unload"), fauxAssistantMessage("answer after it")]);
		const wakes: string[] = [];
		let loaded = true;
		Object.assign(harness.session, {
			prepareCommand: async () => {
				if (loaded) return () => {};
				loaded = true;
				wakes.push("load");
				await load();
				return () => wakes.push("release");
			},
		});
		const pane = host.pane(host.grant("a"), 100, 30);
		await pane.waitFor("/ commands");
		await pane.type("first");
		await pane.waitFor("answer before the unload");
		pane.sendKey("half a dra");
		await pane.waitFor("half a dra");
		expect(ui.heldBy()).toBeUndefined();

		loaded = false;
		ui.release("reload");
		pane.resize(90, 28);
		// Focus reports are not a user.
		pane.sendKey("\x1b[I");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(pane.text()).toContain("answer before the unload");
		expect(pane.text()).toContain("half a dra");
		expect(wakes).toEqual([]);

		pane.sendKey("ft");
		await pane.waitFor("half a draft");
		await waitUntil(() => wakes.length === 2, "the session to be released after the keys");
		expect(wakes).toEqual(["load", "release"]);
		pane.sendKey("\r");
		await pane.waitFor("answer after it");
		expect(userTexts(harness.session.messages)).toEqual(["first", "half a draft"]);
	});

	it("shows an unloaded seat to a pane that attaches, and lets it leave", async () => {
		const host = await open(["a"]);
		const { ui, load } = interfaces.get("a")!;
		Object.assign(seat(host, "a").session, {
			prepareCommand: async () => {
				await load();
				return () => {};
			},
		});
		const first = host.pane(host.grant("a"), 100, 30);
		await first.waitFor("/ commands");
		first.kill();
		await first.exited;
		ui.release("reload");

		const second = host.pane(host.grant("a"), 100, 30);
		await second.waitFor("/ commands");
		second.sendKey("\x04");
		expect(await second.exited).toBe(0);
		expect(second.onAlternateScreen()).toBe(false);
	});

	it("ends only the pane of a seat whose interface throws", async () => {
		let broken = false;
		const host = await open(
			["a", "b"],
			[
				(pi) => {
					pi.registerCommand("break", {
						handler: async (_args, ctx) => {
							broken = true;
							ctx.ui.setWidget("bad", () => ({
								render: () => {
									// Where the host's `uncaughtException` handler would run for an error thrown here.
									if (broken) expect(endFailedSeat(new Error("a line that is too wide"))).toBe(true);
									broken = false;
									return [];
								},
								invalidate: () => {},
							}));
						},
					});
				},
			],
		);
		seat(host, "b").setResponses([fauxAssistantMessage("b still answers")]);
		const paneA = host.pane(host.grant("a"), 100, 30);
		const paneB = host.pane(host.grant("b"), 100, 30);
		await paneA.waitFor("/ commands");
		await paneB.waitFor("/ commands");
		await paneA.type("/break");

		expect(await paneA.exited).toBe(0);
		expect(paneA.onAlternateScreen()).toBe(false);
		expect(paneA.text()).toContain("the interface failed: a line that is too wide");
		await paneB.type("still there?");
		await paneB.waitFor("b still answers");
		expect(endFailedSeat(new Error("outside of every seat"))).toBe(false);

		const again = host.pane(host.grant("a"), 100, 30);
		await again.waitFor("/ commands");
	});

	it("gives every pane its normal screen back when the host stops", async () => {
		const host = await open(["a"]);
		const pane = host.pane(host.grant("a"), 100, 30);
		await pane.waitFor("/ commands");
		await waitUntil(() => pane.onAlternateScreen(), "the interface's own screen");

		await host.server.close();

		await pane.exited;
		expect(pane.onAlternateScreen()).toBe(false);
	});
});
