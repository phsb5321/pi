/**
 * PORT-HARDEN F8: a relay pane has the same powers as the session it fronts.
 *
 * The pane is a real pty running the C relay, so the test drives it the way a user does: it types,
 * it presses a key, and it reads the screen. The host is the shared session host, so every command,
 * tool row, question and abort goes through the attachment API.
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { harnessClient, paneSuite, startPaneHost, waitUntil } from "./fixtures/relay-pane.ts";
import { createTestUiContext, type Harness } from "./harness.ts";

describe("shared host relay pane parity", () => {
	const { relay, cleanups } = paneSuite("pi-relay-parity-");
	/** The answers the test's extension got from the pane. */
	const approvals: boolean[] = [];

	afterEach(() => {
		approvals.length = 0;
	});

	async function setup() {
		const host = await startPaneHost<Harness>({
			relay,
			cleanups,
			clients: [
				harnessClient({
					clientId: "a",
					extensionFactories: [
						(pi) => {
							pi.registerCommand("ask", {
								description: "Ask the pane for approval",
								handler: async (_args, ctx) => {
									approvals.push(await ctx.ui.confirm("Approve?", "Run it?"));
								},
							});
						},
					],
					// The pane answers the questions the host asks (F8).
					prepare: async (harness, context) => {
						await harness.session.bindExtensions({
							uiContext: createTestUiContext({
								confirm: async (title, message) => {
									const answer = await context.requestUI({ method: "confirm", title, message });
									return "confirmed" in answer && answer.confirmed;
								},
							}),
						});
					},
				}),
			],
		});
		return { ...host, a: host.values.get("a")! };
	}

	/** A host with one pane already attached to client "a". */
	async function attached() {
		const host = await setup();
		const paneA = host.pane(host.grant("a"));
		await paneA.waitFor(`shared session ${host.a.session.sessionId}`);
		return { ...host, paneA };
	}

	it("runs a slash command typed in the pane in the host session", async () => {
		const { paneA, a } = await attached();

		await paneA.type("/name relay-pane");
		await waitUntil(() => a.session.sessionManager.getSessionName() === "relay-pane", "the host session to be named");
		expect(a.session.sessionManager.getSessionName()).toBe("relay-pane");
	});

	it("shows a tool row for the tool the host runs", async () => {
		const { paneA, a } = await attached();

		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "printf parity" }), { stopReason: "toolUse" }),
		]);
		await paneA.type("run it");
		// The row is the host's tool execution, not the assistant message that asked for it.
		await paneA.waitFor("v bash");
		expect(paneA.text()).toContain("v bash");
	});

	it("stops the turn when the pane presses the abort key", async () => {
		const { paneA, a } = await attached();

		let reached!: () => void;
		const reachedProvider = new Promise<void>((resolve) => {
			reached = resolve;
		});
		a.setResponses([
			async (_context, options) => {
				reached();
				// The answer never comes: only the abort ends this turn.
				await new Promise<void>((resolve) => {
					const signal = options?.signal;
					if (!signal || signal.aborted) resolve();
					else signal.addEventListener("abort", () => resolve(), { once: true });
				});
				return fauxAssistantMessage("never answered");
			},
		]);

		await paneA.type("a long question");
		await reachedProvider;
		paneA.sendKey("\x03");
		await waitUntil(
			() => a.eventsOfType("agent_settled").some((event) => event.aborted),
			"the host turn to be aborted",
		);
	});

	it("answers the host's question from the pane", async () => {
		const { paneA } = await attached();

		await paneA.type("/ask");
		await paneA.waitFor("Approve?");
		expect(approvals).toEqual([]);

		await paneA.type("y");
		await waitUntil(() => approvals.length === 1, "the pane's answer to reach the extension");
		expect(approvals).toEqual([true]);
	});
});
