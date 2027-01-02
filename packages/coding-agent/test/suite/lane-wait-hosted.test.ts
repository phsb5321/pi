/** Lane wait inside a hosted seat: whose environment decides, another model, and a host that stops meanwhile. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../../src/core/agent-session.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { planPilotSession, startPilotHost } from "../../src/modes/shared-host/pilot-host.ts";
import { makeTrustedRoot } from "../fixtures/trusted-root.ts";

const MINUTE = 60_000;
type Reply = () => AssistantMessage;
const closedLane: Reply = () => ({
	...fauxAssistantMessage("", { stopReason: "error", errorMessage: "usage limit reached" }),
	retryAfterMs: 40 * MINUTE,
});
const brokenLane: Reply = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 unavailable" });
const openLane: Reply = () => fauxAssistantMessage("the lane is open again");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("lane wait in a hosted seat", () => {
	const undo: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of undo.splice(0).reverse()) await step();
	});

	async function start(root: string, reply: Reply, drainMs = 1500) {
		const at = (name: string) => join(root, name);
		for (const dir of ["agent", "cwd", "sessions", "sock", "scratch"])
			mkdirSync(at(dir), { recursive: true, mode: 0o700 });
		const calls: number[] = [];
		const events: AgentSessionEvent[] = [];
		const sessions: AgentSession[] = [];
		const host = await startPilotHost({
			sessionsDir: at("sessions"),
			socketDir: at("sock"),
			scratchDir: at("scratch"),
			agentDir: at("agent"),
			extensions: "builtin",
			drainMs,
			resolveSeatBinding: () => ({ provider: "faux", model: "echo", authorize: () => true }),
			createModelRuntime: () => runtimeWith(at("agent"), reply, calls),
			plan: (request, deps) => {
				const inner = planPilotSession(request, deps);
				return {
					...inner,
					create: async (context) => {
						const session = await inner.create(context);
						sessions.push(session);
						session.subscribe((event) => events.push(event));
						return session;
					},
				};
			},
		});
		let closed: Promise<void> | undefined;
		const close = () => {
			closed ??= host.close();
			return closed;
		};
		undo.push(close);
		const sessionFile = join(host.sessionsDir, "a.jsonl");
		const open = async (env: Record<string, string>, unloaded?: boolean) => {
			const credentials = await host.opener.open({ sessionFile, cwd: at("cwd"), env, unloaded });
			const pane = host.host.attach(credentials);
			host.opener.release(credentials.clientId);
			return pane;
		};
		const journal = () =>
			existsSync(at("turns")) ? readdirSync(at("turns")).filter((name) => name.endsWith(".json")) : [];
		const transcript = () =>
			readFileSync(sessionFile, "utf8")
				.trimEnd()
				.split("\n")
				.slice(1)
				.map((line) => JSON.parse(line))
				.map((entry) =>
					entry.type === "message"
						? `${entry.message.role}${entry.message.stopReason ? `:${entry.message.stopReason}` : ""}`
						: entry.type === "custom_message"
							? `note:${entry.customType}`
							: entry.type,
				)
				.filter((name) => /user|assistant|note|context_edit/.test(name));
		return { host, close, open, calls, events, sessions, journal, transcript };
	}

	function root(): string {
		const dir = makeTrustedRoot("pi-lane-hosted-");
		undo.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	const seen = (events: AgentSessionEvent[], type: string) => events.some((event) => event.type === type);

	it.each([
		{ name: "only the pane asks for it", hostFlag: undefined, paneFlag: "1", waits: true },
		{ name: "the pane switches it off", hostFlag: "1", paneFlag: "0", waits: false },
	])("env: $name", async ({ hostFlag, paneFlag, waits }) => {
		vi.stubEnv("PI_LANE_WAIT", hostFlag);
		const { open, events, sessions } = await start(root(), closedLane);
		const pane = await open({ PI_LANE_WAIT: paneFlag });
		void pane.prompt("work").catch(() => {});
		await vi.waitFor(() => expect(seen(events, "agent_end")).toBe(true), { timeout: 30_000 });
		await pause(500);
		expect(sessions[0].extensionRunner.createContext().mode).toBe("tui");
		expect(seen(events, "lane_wait")).toBe(waits);
		expect(sessions[0].isStreaming).toBe(waits);
	});

	it("keeps a terminal turn in the hosted TUI transcript without a pending continuation", async () => {
		const { open, events, sessions, calls, transcript, journal } = await start(root(), () => ({
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 insufficient_quota" }),
			retryAfterMs: MINUTE,
		}));
		const pane = await open({ PI_LANE_WAIT: "1" });
		await pane.prompt("one request");
		expect(sessions[0].extensionRunner.createContext().mode).toBe("tui");
		expect(events.filter((event) => event.type === "agent_end").map((event) => event.willRetry)).toEqual([false]);
		expect(seen(events, "lane_wait")).toBe(false);
		expect(calls).toHaveLength(1);
		expect(transcript()).toEqual(["user", "assistant:error"]);
		expect(journal()).toEqual([]);
	});

	it("refuses another model while the seat waits, and keeps the assigned one", async () => {
		const { open, events, sessions, calls } = await start(root(), closedLane);
		const pane = await open({ PI_LANE_WAIT: "1" });
		void pane.prompt("work").catch(() => {});
		await vi.waitFor(() => expect(seen(events, "lane_wait")).toBe(true), { timeout: 30_000 });
		const [session] = sessions;
		// What /model calls.
		await expect(session.setModel(session.modelRuntime.getModel("faux", "other")!)).rejects.toThrow(
			"assigned to faux/echo",
		);
		expect(session.model?.id).toBe("echo");
		expect(session.isStreaming).toBe(true);
		expect(calls).toHaveLength(1);
		await session.setModel(session.modelRuntime.getModel("faux", "echo")!);
	});

	it.each([
		{ name: "lane wait", flag: "1", reply: closedLane, event: "lane_wait" },
		{ name: "ordinary retry", flag: "0", reply: brokenLane, event: "auto_retry_start" },
	])("continues a turn after a host stop during: $name", async ({ flag, reply, event }) => {
		const dir = root();
		mkdirSync(join(dir, "agent"), { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, "agent", "settings.json"), JSON.stringify({ retry: { baseDelayMs: 10 * MINUTE } }));
		const drainMs = flag === "1" ? 60_000 : 1500;
		const before = await start(dir, reply, drainMs);
		void (await before.open({ PI_LANE_WAIT: flag })).prompt("work").catch(() => {});
		await vi.waitFor(() => expect(seen(before.events, event)).toBe(true), { timeout: 30_000 });
		await pause(200);
		const t0 = Date.now();
		await before.close();
		// A waiting seat does not use up the time that running steps get.
		expect(Date.now() - t0).toBeLessThan(10_000);
		expect(before.journal()).toHaveLength(1);

		// The lane is open again when the next host starts.
		const after = await start(dir, openLane);
		await after.open({ PI_LANE_WAIT: flag }, true);
		await vi.waitFor(() => expect(after.transcript().at(-1)).toBe("assistant:stop"), { timeout: 30_000 });
		await vi.waitFor(() => expect(after.journal()).toEqual([]), { timeout: 5_000 });
		expect(after.calls).toHaveLength(1);
	});
});

async function runtimeWith(agentDir: string, reply: Reply, calls: number[]): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	const faux = registerFauxProvider({ models: [{ id: "echo" }, { id: "other" }] });
	const inner = getApiProvider(faux.api)!;
	const step: FauxResponseFactory = () => {
		calls.push(Date.now());
		return reply();
	};
	registerApiProvider(
		{
			api: faux.api,
			stream: inner.stream,
			streamSimple: (model, context, options) => {
				faux.appendResponses([step]);
				return inner.streamSimple(model, context, options);
			},
		},
		"lane-hosted-test",
	);
	runtime.registerProvider("faux", {
		baseUrl: faux.models[0].baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map((model) => ({
			id: model.id,
			name: model.name,
			api: faux.api,
			reasoning: model.reasoning,
			input: model.input,
			cost: model.cost,
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		})),
	});
	return runtime;
}
