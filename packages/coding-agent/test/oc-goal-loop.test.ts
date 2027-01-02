import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { createGoalExtension } from "../src/extensions/goal/index.ts";
import { type GoalState, readGoalEntry } from "../src/extensions/goal/state.ts";
import { createHarness, getMessageText, type Harness } from "./suite/harness.ts";

const OBJECTIVE = "make the tests pass";

function judgeReplying(replies: string[]): { judge: (prompt: string) => Promise<string>; prompts: string[] } {
	const prompts: string[] = [];
	const judge = async (prompt: string): Promise<string> => {
		prompts.push(prompt);
		return replies[Math.min(prompts.length - 1, replies.length - 1)] ?? "";
	};
	return { judge, prompts };
}

function goalState(harness: Harness): GoalState | undefined {
	const entry = readGoalEntry(harness.sessionManager.getBranch());
	return entry?.kind === "state" ? entry.state : undefined;
}

function goalMessages(harness: Harness): string[] {
	const messages: string[] = [];
	for (const entry of harness.sessionManager.getEntries()) {
		if (entry.type === "custom_message" && entry.customType === "goal") messages.push(String(entry.content));
	}
	return messages;
}

async function settled(harness: Harness, runs = 1): Promise<void> {
	const seen = () => expect(harness.eventsOfType("agent_settled").length).toBeGreaterThanOrEqual(runs);
	await vi.waitFor(seen, { timeout: 10_000 });
}

const noteTool: AgentTool = {
	name: "note",
	label: "Note",
	description: "Record evidence",
	parameters: Type.Object({ text: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "3 tests passed" }], details: {} }),
};

describe("goal loop", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("keeps working until the reviewer sees evidence, then settles", async () => {
		const { judge, prompts } = judgeReplying([
			'{"verdict":"continue","reason":"No test output shown","next_step":"Run the tests"}',
			'{"verdict":"done","reason":"The test run shows 3 passed"}',
		]);
		const harness = await createHarness({
			tools: [noteTool],
			initialActiveToolNames: ["note"],
			extensionFactories: [{ factory: createGoalExtension({ judge, maxRounds: 5, maxStalls: 3 }) }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("I think I'm done"),
			fauxAssistantMessage(fauxToolCall("note", { text: "run" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Here is the test output"),
		]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);

		expect(prompts).toHaveLength(2);
		expect(goalState(harness)).toMatchObject({
			status: "done",
			reason: "The test run shows 3 passed",
			rounds: 1,
		});
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("starts the loop from the kickoff message the command sends", async () => {
		const { judge } = judgeReplying(['{"verdict":"done","reason":"already met"}']);
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge }) }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);

		const kickoff = harness.session.messages.map((message) => getMessageText(message)).join("\n");
		expect(kickoff).toContain(`<untrusted_objective>\n${OBJECTIVE}\n</untrusted_objective>`);
		expect(kickoff).toContain("A goal is now active for this session");
		expect(goalState(harness)?.status).toBe("done");
	});

	it("feeds the reviewer's reason back into the next round", async () => {
		const { judge, prompts } = judgeReplying([
			'{"verdict":"continue","reason":"No test output shown","next_step":"Run the tests"}',
			'{"verdict":"done","reason":"output shown"}',
		]);
		const harness = await createHarness({
			tools: [noteTool],
			initialActiveToolNames: ["note"],
			extensionFactories: [{ factory: createGoalExtension({ judge }) }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("I think I'm done"),
			fauxAssistantMessage(fauxToolCall("note", { text: "run" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Here is the test output"),
		]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);

		const continuation = goalMessages(harness).at(-1) ?? "";
		expect(continuation).toContain("Reason the goal is not met yet: No test output shown");
		expect(continuation).toContain("Suggested next step: Run the tests");
		expect(prompts[1]).toContain("tool result (note, ok): 3 tests passed");
		expect(prompts[1]).toContain("without taking actions or calling tools");
		expect(prompts[1]).toContain("</untrusted_objective>");
	});

	it("stops at the round cap instead of looping forever", async () => {
		const prompts: string[] = [];
		const judge = async (prompt: string): Promise<string> => {
			prompts.push(prompt);
			return `{"verdict":"continue","reason":"gap number ${prompts.length}"}`;
		};
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge, maxRounds: 3 }) }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("step one"),
			fauxAssistantMessage("step two"),
			fauxAssistantMessage("step three"),
			fauxAssistantMessage("step four"),
			fauxAssistantMessage("step five"),
		]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);

		expect(prompts).toHaveLength(3);
		expect(harness.faux.state.callCount).toBe(4);
		expect(goalState(harness)).toMatchObject({
			status: "paused",
			rounds: 3,
			reason: "Goal reached maximum rounds (3)",
		});
	});

	it("stops after repeated rounds without progress", async () => {
		const { judge, prompts } = judgeReplying(['{"verdict":"continue","reason":"still missing X"}']);
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge, maxRounds: 10, maxStalls: 2 }) }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("no progress"),
			fauxAssistantMessage("no progress"),
			fauxAssistantMessage("no progress"),
			fauxAssistantMessage("no progress"),
		]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);

		expect(prompts).toHaveLength(3);
		expect(goalState(harness)?.status).toBe("paused");
		expect(goalState(harness)?.reason).toContain("Not making progress: still missing X");
	});

	it("never calls an unreviewable goal done", async () => {
		const { judge, prompts } = judgeReplying(["looks good to me!"]);
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge, maxRounds: 10, maxStalls: 2 }) }],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("all done"),
			fauxAssistantMessage("all done"),
			fauxAssistantMessage("all done"),
			fauxAssistantMessage("all done"),
		]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);

		const state = goalState(harness);
		expect(state?.status).toBe("paused");
		expect(state?.reason).toContain("Reviewer returned an invalid verdict");
		// Two calls per round, one retry each, bounded by the stall cap.
		expect(prompts).toHaveLength(6);
	});

	it("clears a goal through the command and stops reviewing", async () => {
		const { judge, prompts } = judgeReplying(['{"verdict":"done","reason":"met already"}']);
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge }) }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("met"), fauxAssistantMessage("hello")]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await settled(harness);
		await harness.session.prompt("/goal off");
		await harness.session.prompt("hello");
		await settled(harness, 2);

		expect(prompts).toHaveLength(1);
		expect(readGoalEntry(harness.sessionManager.getBranch())).toEqual({ kind: "cleared" });
	});

	it("pauses a goal a previous process left active", async () => {
		const { judge, prompts } = judgeReplying(['{"verdict":"done","reason":"ok"}']);
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendCustomEntry("goal", {
			kind: "state",
			state: {
				objective: OBJECTIVE,
				status: "active",
				bootId: "boot-1",
				rounds: 1,
				stalls: 0,
				startedAt: 1,
				updatedAt: 2,
			},
		});
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [{ factory: createGoalExtension({ judge, bootId: "boot-2" }) }],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hello");
		await settled(harness);

		expect(prompts).toEqual([]);
		expect(goalState(harness)).toMatchObject({
			status: "paused",
			reason: "Session resumed in a new process — goal paused for review",
		});
	});

	it("keeps reviewing a goal this process armed", async () => {
		const { judge, prompts } = judgeReplying(['{"verdict":"done","reason":"ok"}']);
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendCustomEntry("goal", {
			kind: "state",
			state: {
				objective: OBJECTIVE,
				status: "active",
				bootId: "boot-1",
				rounds: 1,
				stalls: 0,
				startedAt: 1,
				updatedAt: 2,
			},
		});
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [{ factory: createGoalExtension({ judge, bootId: "boot-1" }) }],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hello");
		await settled(harness);

		expect(prompts).toHaveLength(1);
		expect(goalState(harness)?.status).toBe("done");
	});

	it("leaves a session without a goal untouched", async () => {
		const { judge, prompts } = judgeReplying(['{"verdict":"done","reason":"ok"}']);
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge }) }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hello");
		await settled(harness);

		expect(prompts).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(readGoalEntry(harness.sessionManager.getBranch())).toBeUndefined();
	});

	it("reminds the model of the objective in the system prompt", async () => {
		const { judge } = judgeReplying(['{"verdict":"done","reason":"ok"}']);
		const harness = await createHarness({
			extensionFactories: [{ factory: createGoalExtension({ judge }) }],
		});
		harnesses.push(harness);
		// Only a running session carries the reminder: once it settles, it is back on its base prompt.
		// The reply is held until the prompt has been read.
		const reply = Promise.withResolvers<AssistantMessage>();
		harness.setResponses([() => reply.promise]);

		await harness.session.prompt(`/goal ${OBJECTIVE}`);
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(1), { timeout: 10_000 });

		expect(harness.session.systemPrompt).toContain("<system-update>");
		expect(harness.session.systemPrompt).toContain(OBJECTIVE);

		reply.resolve(fauxAssistantMessage("done"));
		await settled(harness);
	});
});
