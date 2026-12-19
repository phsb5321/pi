/**
 * RAM-RELAY-SLASH-PARITY: a built-in the host does not run is refused, never prompted.
 *
 * A relay pane forwards every `/`-prefixed line to `attachment.command(text)`. Before this row the host
 * ran `name`, `thinking`, `abort` and `reload`, and sent every other built-in to the model as text. Here
 * `/compact` executes, the other built-ins are refused with a reason, an unknown command still reaches
 * the model, and an extension command is still dispatched by the session.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { SessionLru } from "../../src/core/shared-session-lru.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../src/core/slash-commands.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("shared session host: relay slash parity", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function root(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-relay-parity-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return dir;
	}

	async function openPane(host: SharedSessionHost, clientId: string, base: string) {
		const cwd = join(base, `cwd-${clientId}`);
		mkdirSync(cwd, { recursive: true });
		const seed = SessionManager.create(cwd, join(base, `sessions-${clientId}`));
		seed.appendMessage({ role: "user", content: "seed question", timestamp: Date.now() });
		seed.appendMessage(fauxAssistantMessage("seed answer"));
		const sessionFile = seed.getSessionFile()!;

		const extensionCommands: string[] = [];
		const loads: Harness[] = [];
		const lru = new SessionLru({
			maxLive: 1,
			async load(file, context) {
				const harness = await createHarness({
					cwd: context.cwd,
					sessionManager: SessionManager.open(file),
					extensionFactories: [
						(pi) => {
							pi.registerCommand("local-only", {
								description: "A command of the session",
								handler: async () => {
									extensionCommands.push("local-only");
								},
							});
						},
					],
				});
				loads.push(harness);
				return { session: harness.session, release: () => harness.cleanup() };
			},
		});
		const credentials = { clientId, secret: `secret-${clientId}` };
		await host.register({ ...credentials, cwd, env: { PATH: process.env.PATH }, open: lru.open(sessionFile) });
		const attachment = host.attach(credentials);
		cleanups.push(() => {
			attachment.detach();
		});
		return { attachment, loads, sessionFile, extensionCommands };
	}

	it("refuses every built-in the host does not run, and the model never sees one", async () => {
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const { attachment, loads } = await openPane(host, "a", root());

		const hostNames = new Set(attachment.commands().map((command) => command.name));
		const refused = BUILTIN_SLASH_COMMANDS.map((command) => command.name).filter((name) => !hostNames.has(name));
		// 24 built-ins: name, thinking, reload and compact are host commands.
		expect(BUILTIN_SLASH_COMMANDS).toHaveLength(24);
		expect(refused).toHaveLength(20);

		for (const name of refused) {
			await expect(attachment.command(`/${name}`)).rejects.toThrow(
				new RegExp(`^/${name} is not available in a hosted session: `),
			);
		}

		// No refusal reached the model: no agent run started and no message was appended.
		expect(loads).toHaveLength(1);
		expect(loads[0].eventsOfType("agent_start")).toHaveLength(0);
		expect(loads[0].session.messages).toEqual([]);
	});

	it("runs /compact on the host, with and without instructions", async () => {
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const { attachment, loads } = await openPane(host, "a", root());
		await attachment.command("/name load");
		const session = loads[0].session;
		const compact = vi.spyOn(session, "compact").mockResolvedValue(undefined as never);

		await attachment.command("/compact keep the plan");
		expect(compact).toHaveBeenCalledExactlyOnceWith("keep the plan");

		await attachment.command("/compact");
		expect(compact).toHaveBeenCalledTimes(2);
		expect(compact).toHaveBeenLastCalledWith(undefined);
		// A command never prompts.
		expect(loads[0].eventsOfType("agent_start")).toHaveLength(0);
	});

	it("leaves a second pane's session untouched", async () => {
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const base = root();
		const a = await openPane(host, "a", base);
		const b = await openPane(host, "b", base);
		await a.attachment.command("/name load-a");
		await b.attachment.command("/name load-b");
		const runnerB = b.loads[0].session.extensionRunner;
		const messagesB = b.loads[0].session.messages;
		const compactA = vi.spyOn(a.loads[0].session, "compact").mockResolvedValue(undefined as never);

		await a.attachment.command("/compact");
		await expect(a.attachment.command("/model")).rejects.toThrow(/not available in a hosted session/);

		expect(compactA).toHaveBeenCalledTimes(1);
		expect(b.loads[0].session.extensionRunner).toBe(runnerB);
		expect(b.loads[0].session.messages).toEqual(messagesB);
		expect(b.loads[0].eventsOfType("agent_start")).toHaveLength(0);
	});

	it("still sends an unknown command to the model as text, and still dispatches a session command", async () => {
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const { attachment, loads, extensionCommands } = await openPane(host, "a", root());
		await attachment.command("/name load");
		loads[0].setResponses([fauxAssistantMessage("answered")]);

		await attachment.command("/not-a-command hello");

		expect(loads[0].eventsOfType("agent_start").length).toBeGreaterThan(0);
		expect(
			loads[0].session.messages.some(
				(message) => message.role === "user" && getMessageText(message).includes("/not-a-command"),
			),
		).toBe(true);

		// An extension command is dispatched by the session, not refused and not prompted.
		await attachment.command("/local-only");
		expect(extensionCommands).toEqual(["local-only"]);
	});
});
