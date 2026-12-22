/**
 * PORT-HARDEN F8, the LRU-backed route: a pane's commands and abort reach the session behind the
 * idle-evicted stand-in.
 *
 * The host is the real SharedSessionHost, the session comes from the real SessionLru.open on a real
 * transcript file, and the loaded session is a harness AgentSession opened on that file. A command
 * never prompts, so no provider call can happen here.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { SessionLru } from "../../src/core/shared-session-lru.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("shared session host: commands and abort on an evicted session", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup(options: { gateLoad?: boolean } = {}) {
		const root = mkdtempSync(join(tmpdir(), "pi-lru-commands-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		// A real transcript: one user message and one answer, written by a SessionManager.
		const seed = SessionManager.create(cwd, join(root, "sessions"));
		seed.appendMessage({ role: "user", content: "seed question", timestamp: Date.now() });
		seed.appendMessage(fauxAssistantMessage("seed answer"));
		const sessionFile = seed.getSessionFile()!;

		const loads: Harness[] = [];
		let loadStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			loadStarted = resolve;
		});
		let releaseLoad!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseLoad = resolve;
		});
		const lru = new SessionLru({
			maxLive: 1,
			async load(file, context) {
				loadStarted();
				if (options.gateLoad) await gate;
				const harness = await createHarness({
					cwd: context.cwd,
					sessionManager: SessionManager.open(file),
					extensionFactories: [
						(pi) => {
							pi.registerCommand("local-only", {
								description: "A command of the session",
								handler: async () => {},
							});
						},
					],
				});
				loads.push(harness);
				return { session: harness.session, release: () => harness.cleanup() };
			},
		});
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const credentials = { clientId: "a", secret: "secret-a" };
		await host.register({ ...credentials, cwd, env: { PATH: process.env.PATH }, open: lru.open(sessionFile) });
		const attachment = host.attach(credentials);
		cleanups.push(() => {
			attachment.detach();
		});
		return { attachment, host, credentials, lru, sessionFile, loads, cwd, started, releaseLoad };
	}

	it("lists the host commands while cold and the session's own commands once loaded", async () => {
		const { attachment, lru, loads } = await setup();
		const cold = attachment.commands().map((command) => command.name);
		expect(cold).toEqual(["name", "thinking", "abort", "reload", "compact"]);
		// A legacy host must not clear the process registry, even when a pane explicitly asks.
		await expect(attachment.command("/reload")).rejects.toThrow("isolated provider registry");
		// A listing must not load a session: that would break the live bound.
		expect(loads).toHaveLength(0);
		expect(lru.liveCount).toBe(0);

		await attachment.command("/name loaded");
		const loaded = attachment.commands().map((command) => command.name);
		expect(loaded).toContain("local-only");
		expect(loads).toHaveLength(1);
	});

	it("refuses input during reload and after a failed reload until an explicit retry succeeds", async () => {
		const harness = await createHarness();
		cleanups.push(() => harness.cleanup());
		const host = new SharedSessionHost({ isolateApiProviders: true });
		cleanups.push(() => host.close());
		const credentials = { clientId: "a", secret: "reload-secret" };
		await host.register({
			...credentials,
			cwd: harness.session.sessionManager.getCwd(),
			env: {},
			open: async () => harness.session,
		});
		const pane = host.attach(credentials);
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		vi.spyOn(harness.session, "reload")
			.mockImplementationOnce(async () => {
				started.resolve();
				await gate.promise;
				throw new Error("Reload fixture failure");
			})
			.mockResolvedValueOnce(undefined);
		const reload = pane.command("/reload");
		await started.promise;
		try {
			await expect(pane.prompt("too early")).rejects.toThrow("reload in progress");
			await expect(pane.command("/reload")).rejects.toThrow("reload in progress");
		} finally {
			gate.resolve();
		}
		await expect(reload).rejects.toThrow("fixture failure");
		await expect(pane.prompt("still too early")).rejects.toThrow("retry /reload");
		await pane.command("/reload");
		await pane.command("/name recovered");
		expect(harness.session.sessionManager.getSessionName()).toBe("recovered");
	});

	it("runs /name on a cold session and persists it in the transcript", async () => {
		const { attachment, sessionFile, loads } = await setup();
		await attachment.command("/name renamed");
		expect(loads).toHaveLength(1);
		expect(loads[0].session.sessionManager.getSessionName()).toBe("renamed");
		// The mutation is on disk, not only in the loaded session.
		expect(readFileSync(sessionFile, "utf8")).toContain("renamed");
		// A command never prompts: the session never started an agent run, so no provider call happened.
		expect(loads[0].eventsOfType("agent_start")).toHaveLength(0);
		expect(loads[0].session.messages).toEqual([]);
	});

	it("runs /thinking on a cold session and keeps the level on the loaded session", async () => {
		const { attachment, loads } = await setup();
		await attachment.command("/name load");
		const levels = loads[0].session.getAvailableThinkingLevels();
		expect(levels.length).toBeGreaterThan(0);
		const level = levels.at(-1)!;
		await attachment.command(`/thinking ${level}`);
		expect(loads[0].session.thinkingLevel).toBe(level);
		await expect(attachment.command("/thinking not-a-level")).rejects.toThrow(/Unknown thinking level/);
	});

	it("refuses a level a cold session cannot validate instead of guessing", async () => {
		const { attachment } = await setup();
		// Cold: prepareCommand() loads first, so the refusal is the session's own, not a stand-in guess.
		await expect(attachment.command("/thinking not-a-level")).rejects.toThrow(/Unknown thinking level/);
	});

	it("aborts nothing on a cold idle session and does not load it", async () => {
		const { attachment, lru, loads } = await setup();
		await attachment.abort();
		expect(loads).toHaveLength(0);
		expect(lru.liveCount).toBe(0);
	});

	it("reaches the session's abort while a prompt is starting", async () => {
		const { attachment, loads } = await setup();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = attachment.prompt("a question");
		// The load is in flight: an abort now must reach the session that is about to run the turn.
		await vi.waitFor(() => expect(loads).toHaveLength(1), { timeout: 3000 });
		const aborts = vi.spyOn(loads[0].session, "abort");
		await attachment.abort();
		expect(aborts).toHaveBeenCalledTimes(1);
		release();
		await started.catch(() => undefined);
		await gate;
	});

	it("forwards abort on a loaded session", async () => {
		const { attachment, loads } = await setup();
		await attachment.command("/name loaded");
		const aborts = vi.spyOn(loads[0].session, "abort");
		await attachment.abort();
		expect(aborts).toHaveBeenCalledTimes(1);
	});

	it("answers messages() from the transcript while cold and forwards the loaded session's messages", async () => {
		const { attachment, loads } = await setup();
		expect(attachment.messages().map((message) => getMessageText(message))).toEqual(["seed question", "seed answer"]);
		expect(loads).toHaveLength(0);
		await attachment.command("/name loaded");
		expect(loads).toHaveLength(1);
		expect(attachment.messages()).toEqual(loads[0].session.messages);

		loads[0].setResponses([fauxAssistantMessage("an answer")]);
		await attachment.prompt("a question");
		expect(attachment.messages().some((message) => getMessageText(message) === "an answer")).toBe(true);
	});

	it("rejects a command whose load outlived its attachment and leaves the replacement usable", async () => {
		const { attachment, host, credentials, sessionFile, loads, started, releaseLoad } = await setup({
			gateLoad: true,
		});
		// The old attachment starts a command; the stand-in's load is held.
		const stale = attachment.command("/name stale-owner-write");
		await started;

		const cursor = attachment.detach();
		const replacement = host.attach(credentials, { after: cursor });
		cleanups.push(() => {
			replacement.detach();
		});
		releaseLoad();

		// The stale input must not mutate the session the replacement now fronts.
		await expect(stale).rejects.toThrow(/detached/);
		expect(loads).toHaveLength(1);
		expect(loads[0].session.sessionManager.getSessionName()).not.toBe("stale-owner-write");
		expect(readFileSync(sessionFile, "utf8")).not.toContain("stale-owner-write");
		// Nothing ran: a rejected command starts no agent run, so no provider call happened.
		expect(loads[0].eventsOfType("agent_start")).toHaveLength(0);

		// The replacement still works and the session was not disposed or closed.
		await replacement.command("/name fresh-owner");
		expect(loads[0].session.sessionManager.getSessionName()).toBe("fresh-owner");
		expect(replacement.commands().map((command) => command.name)).toContain("local-only");
	});

	it("refuses a command on a detached attachment without loading the session", async () => {
		const { attachment, loads, lru } = await setup();
		attachment.detach();
		await expect(attachment.command("/name late")).rejects.toThrow(/detached/);
		expect(loads).toHaveLength(0);
		expect(lru.liveCount).toBe(0);
	});

	it("keeps the session pinned across a command when an eviction is queued behind the same load", async () => {
		const { attachment, lru, sessionFile, loads, started, releaseLoad } = await setup({ gateLoad: true });
		// The review's sequence: an explicit load, an eviction queued behind it, a command admitted while
		// the load is pending.
		const loading = lru.load(attachment.sessionId);
		await started;
		const evicting = loading.then(() => lru.evictIdle());
		const command = attachment.command("/name pinned-owner");
		releaseLoad();
		await loading;
		await evicting;
		await command;

		expect(loads).toHaveLength(1);
		expect(loads[0].session.sessionManager.getSessionName()).toBe("pinned-owner");
		expect(readFileSync(sessionFile, "utf8")).toContain("pinned-owner");
		// A command never prompts, so no provider call happened.
		expect(loads[0].eventsOfType("agent_start")).toHaveLength(0);
		// The pin ends with the command: the idle session is evicted again.
		expect(await lru.evictIdle()).toBe(1);
		expect(lru.liveCount).toBe(0);
	});
});
