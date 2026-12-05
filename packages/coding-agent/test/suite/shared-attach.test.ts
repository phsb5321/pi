import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const PROBE = 'printf "%s|%s|%s" "$SHARED_ATTACH_MARK" "$PWD" "$PI_SESSION_ID"';

interface Client {
	harness: Harness;
	cwd: string;
}

describe("shared session host: two clients on one host", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		delete process.env.SHARED_ATTACH_MARK;
	});

	async function setup() {
		// The host process's own env must never reach a client's tools.
		process.env.SHARED_ATTACH_MARK = "host";
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const root = mkdtempSync(join(tmpdir(), "pi-shared-attach-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const clients = new Map<string, Client>();
		for (const [clientId, mark] of [
			["a", "alpha"],
			["b", "beta"],
		] as const) {
			const cwd = join(root, `cwd-${clientId}`);
			mkdirSync(cwd);
			await host.register({
				clientId,
				secret: `secret-${clientId}`,
				cwd,
				env: { PATH: process.env.PATH, SHARED_ATTACH_MARK: mark },
				async open(context) {
					const harness = await createHarness({
						cwd: context.cwd,
						tools: [createBashTool(context.cwd, { spawnHook: context.spawnHook })],
						sessionManager: SessionManager.create(context.cwd, join(root, "sessions")),
					});
					cleanups.push(() => harness.cleanup());
					clients.set(clientId, { harness, cwd: context.cwd });
					return harness.session;
				},
			});
		}
		return { host, a: clients.get("a")!, b: clients.get("b")! };
	}

	it("gives each client its own session id, cwd and environment snapshot", async () => {
		const { host, a, b } = await setup();
		const attachA = host.attach({ clientId: "a", secret: "secret-a" });
		const attachB = host.attach({ clientId: "b", secret: "secret-b" });

		expect(attachA.sessionId).not.toBe(attachB.sessionId);
		expect(attachA.cwd).toBe(a.cwd);
		expect(attachB.cwd).toBe(b.cwd);
		expect(attachA.env.SHARED_ATTACH_MARK).toBe("alpha");
		expect(attachB.env.SHARED_ATTACH_MARK).toBe("beta");
		expect(Object.isFrozen(attachA.env)).toBe(true);

		// The spawned tool sees the client's snapshot, cwd and session, not the host's.
		for (const client of [a, b]) {
			client.harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: PROBE }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
		}
		await attachA.prompt("probe a");
		await attachB.prompt("probe b");
		expect(getMessageText(getToolResult(a.harness, "bash")).trim()).toBe(`alpha|${a.cwd}|${attachA.sessionId}`);
		expect(getMessageText(getToolResult(b.harness, "bash")).trim()).toBe(`beta|${b.cwd}|${attachB.sessionId}`);
	});

	it("never delivers a prompt of client A to client B's event stream", async () => {
		const { host, a, b } = await setup();
		const attachA = host.attach({ clientId: "a", secret: "secret-a" });
		const attachB = host.attach({ clientId: "b", secret: "secret-b" });
		const eventsA: AgentSessionEvent[] = [];
		const eventsB: AgentSessionEvent[] = [];
		attachA.subscribe((event) => eventsA.push(event));
		attachB.subscribe((event) => eventsB.push(event));

		a.harness.setResponses([fauxAssistantMessage("answer for a only")]);
		await attachA.prompt("question from a");

		expect(eventsA.some((event) => event.type === "agent_end")).toBe(true);
		expect(JSON.stringify(eventsA)).toContain("answer for a only");
		expect(eventsB).toEqual([]);
		expect(b.harness.session.messages).toEqual([]);
	});

	it("reattaches a client that detached mid-turn to the same session with no lost entry", async () => {
		const { host, a } = await setup();
		const first = host.attach({ clientId: "a", secret: "secret-a" });
		const sessionId = first.sessionId;
		a.harness.setResponses([fauxAssistantMessage("one")]);
		await first.prompt("turn one");

		let reached!: () => void;
		const reachedProvider = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		a.harness.setResponses([
			async () => {
				reached();
				await gate;
				return fauxAssistantMessage("two");
			},
		]);
		const firstEvents: AgentSessionEvent[] = [];
		first.subscribe((event) => firstEvents.push(event));
		const running = first.prompt("turn two");
		await reachedProvider;

		// Detach while the turn is in flight; the host keeps the session running.
		const seen = a.harness.sessionManager.getEntries().map((entry) => entry.id);
		const cursor = first.detach();
		expect(cursor).toBe(seen.at(-1));
		const eventsAtDetach = firstEvents.length;
		await expect(first.prompt("stale")).rejects.toThrow(/detached/);

		release();
		await running;
		expect(firstEvents.length).toBe(eventsAtDetach);

		const second = host.attach({ clientId: "a", secret: "secret-a" }, { after: cursor });
		expect(second.sessionId).toBe(sessionId);
		const all = a.harness.sessionManager.getEntries().map((entry) => entry.id);
		expect([...seen, ...second.missed.map((entry) => entry.id)]).toEqual(all);
		expect(JSON.stringify(second.missed)).toContain("two");
		expect(second.cursor()).toBe(all.at(-1));
	});

	it("refuses a client with a wrong identity", async () => {
		const { host } = await setup();
		expect(() => host.attach({ clientId: "c", secret: "secret-c" })).toThrow(/refused/);
		expect(() => host.attach({ clientId: "a", secret: "secret-b" })).toThrow(/refused/);
		// A refused attempt does not consume or disturb the real client's attachment.
		const attachA = host.attach({ clientId: "a", secret: "secret-a" });
		expect(() => host.attach({ clientId: "a", secret: "secret-a" })).toThrow(/already attached/);
		attachA.detach();
		expect(() => host.attach({ clientId: "a", secret: "secret-a" }, { after: "no-such-entry" })).toThrow(
			/unknown cursor/,
		);
	});
	// Cases from the different-family review of PR #59 (REVIEW-PR59, 04/12/2026), adapted to this setup.
	it("keeps a detached handle's cursor at its own detach point", async () => {
		const { host, a } = await setup();
		const first = host.attach({ clientId: "a", secret: "secret-a" });
		a.harness.setResponses([fauxAssistantMessage("first reply")]);
		await first.prompt("first prompt");
		const atDetach = first.detach();
		const next = host.attach({ clientId: "a", secret: "secret-a" }, { after: atDetach });
		a.harness.setResponses([fauxAssistantMessage("second reply")]);
		await next.prompt("second prompt");
		expect(next.cursor()).not.toBe(atDetach);
		expect(first.cursor()).toBe(atDetach);
		expect(first.detach()).toBe(atDetach);
	});

	it("does not lose a reply that completes between attach and subscribe", async () => {
		const { host, a } = await setup();
		const first = host.attach({ clientId: "a", secret: "secret-a" });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		a.harness.setResponses([
			async () => {
				reached.resolve();
				await release.promise;
				return fauxAssistantMessage("reply between attach and subscribe");
			},
		]);
		const running = first.prompt("pending turn");
		await reached.promise;
		const next = host.attach({ clientId: "a", secret: "secret-a" }, { after: first.detach() });
		release.resolve();
		await running;
		const events: AgentSessionEvent[] = [];
		next.subscribe((event) => events.push(event));
		expect(JSON.stringify(a.harness.session.messages)).toContain("reply between attach and subscribe");
		expect(JSON.stringify([next.missed, events])).toContain("reply between attach and subscribe");
	});

	it("does not let a replay view or a live event modify host-owned transcript data", async () => {
		const { host, a } = await setup();
		const first = host.attach({ clientId: "a", secret: "secret-a" });
		first.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				Reflect.set(event.message, "content", [{ type: "text", text: "edited by a listener" }]);
			}
		});
		a.harness.setResponses([fauxAssistantMessage("immutable reply")]);
		await first.prompt("turn");
		first.detach();
		const next = host.attach({ clientId: "a", secret: "secret-a" });
		const entry = next.missed.find((item) => item.type === "message" && item.message.role === "assistant");
		if (!entry || entry.type !== "message" || entry.message.role !== "assistant")
			throw new Error("no assistant entry");
		const part = entry.message.content.find((block) => block.type === "text");
		if (!part) throw new Error("no text block");
		Reflect.set(part, "text", "local presentation edit");
		Reflect.set(next.messages()[0], "content", "edited copy");
		next.detach();
		const verify = host.attach({ clientId: "a", secret: "secret-a" });
		const transcript = JSON.stringify([verify.missed, a.harness.session.messages]);
		expect(transcript).toContain("immutable reply");
		expect(transcript).not.toContain("local presentation edit");
		expect(transcript).not.toContain("edited by a listener");
		expect(transcript).not.toContain("edited copy");
	});

	it("refuses attach and register after close", async () => {
		const { host } = await setup();
		await host.close();
		expect(() => host.attach({ clientId: "a", secret: "secret-a" })).toThrow(/closed/);
		await expect(
			host.register({
				clientId: "z",
				secret: "z",
				cwd: "/",
				env: {},
				open: async () => Promise.reject(new Error("unused")),
			}),
		).rejects.toThrow(/closed/);
	});
});
