/**
 * RAM-HOST-RELOAD-COMMAND: a hosted pane sends `/reload` and the host session reloads in place.
 *
 * The host is the real SharedSessionHost, each pane's session comes from the real SessionLru.open on a
 * real transcript file, and the loaded session is a harness AgentSession with its extensions bound. A
 * reload never prompts, so no provider call can happen here.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { SessionLru } from "../../src/core/shared-session-lru.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("shared session host: /reload", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function root(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-host-reload-"));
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

		const lifecycle: string[] = [];
		const loads: Harness[] = [];
		const lru = new SessionLru({
			maxLive: 1,
			async load(file, context) {
				const harness = await createHarness({
					cwd: context.cwd,
					sessionManager: SessionManager.open(file),
					extensionFactories: [
						(pi) => {
							pi.on("session_start", async (event) => {
								lifecycle.push(`start:${event.reason}`);
							});
							pi.on("session_shutdown", async (event) => {
								lifecycle.push(`shutdown:${event.reason}`);
							});
						},
					],
				});
				await harness.session.bindExtensions({ shutdownHandler: () => {} });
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
		return { attachment, credentials, lru, sessionFile, lifecycle, loads };
	}

	it("offers /reload with the host commands, and listing it loads nothing", async () => {
		const host = new SharedSessionHost({ isolateApiProviders: true });
		cleanups.push(() => host.close());
		const pane = await openPane(host, "a", root());

		expect(pane.attachment.commands().map((command) => command.name)).toEqual([
			"name",
			"thinking",
			"abort",
			"reload",
			"compact",
		]);
		expect(pane.loads).toHaveLength(0);
		expect(pane.lru.liveCount).toBe(0);
	});

	it("reloads in place, keeps the session identity and transcript, and preserves the pane's writer", async () => {
		const host = new SharedSessionHost({ isolateApiProviders: true });
		cleanups.push(() => host.close());
		const { attachment, loads, sessionFile, lifecycle } = await openPane(host, "a", root());

		// Load the session, so the state before the reload is observable.
		await attachment.command("/name before-reload");
		const harness = loads[0];
		const session = harness.session;
		const writer = session.sessionManager;
		const runnerBefore = session.extensionRunner;
		const settingsReload = vi.spyOn(harness.settingsManager, "reload");
		const resourcesReload = vi.spyOn(session.resourceLoader, "reload");
		const idBefore = attachment.sessionId;
		const entriesBefore = writer.getEntries().map((entry) => entry.id);
		const fileBefore = readFileSync(sessionFile, "utf8");
		const cursorBefore = attachment.cursor();

		await attachment.command("/reload");

		// The reload happened: settings (keybindings included) and the resource loader (extensions, skills,
		// prompts, themes, context files) reloaded, and the extension runner restarted with reason "reload".
		expect(settingsReload).toHaveBeenCalledTimes(1);
		expect(resourcesReload).toHaveBeenCalledTimes(1);
		expect(lifecycle).toEqual(["start:startup", "shutdown:reload", "start:reload"]);
		expect(session.extensionRunner).not.toBe(runnerBefore);

		// Identity and transcript are unchanged, and the pane keeps its own writer.
		expect(attachment.sessionId).toBe(idBefore);
		expect(writer.getSessionId()).toBe(idBefore);
		expect(session.sessionManager).toBe(writer);
		expect(writer.getEntries().map((entry) => entry.id)).toEqual(entriesBefore);
		expect(readFileSync(sessionFile, "utf8")).toBe(fileBefore);
		expect(attachment.cursor()).toBe(cursorBefore);
		expect(loads).toHaveLength(1);
	});

	it("reloads only the sending pane's session", async () => {
		const host = new SharedSessionHost({ isolateApiProviders: true });
		cleanups.push(() => host.close());
		const base = root();
		const a = await openPane(host, "a", base);
		const b = await openPane(host, "b", base);
		await a.attachment.command("/name load-a");
		await b.attachment.command("/name load-b");
		const runnerB = b.loads[0].session.extensionRunner;

		await a.attachment.command("/reload");

		expect(a.lifecycle).toEqual(["start:startup", "shutdown:reload", "start:reload"]);
		expect(b.lifecycle).toEqual(["start:startup"]);
		expect(b.loads[0].session.extensionRunner).toBe(runnerB);
	});
});
