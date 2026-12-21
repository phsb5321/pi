import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../../src/core/shared-session-host.ts";
import { SessionLru } from "../../../src/core/shared-session-lru.ts";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "../harness.ts";

function latch() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

describe("waitForIdle during settlement hooks and nested deferred turns", () => {
	const harnesses: Harness[] = [];
	const roots: string[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
	});

	/** A session whose first settled hook reports in and then waits for the test. */
	async function sessionHeldInSettledHook(...extensions: ExtensionFactory[]) {
		const entered = latch();
		const released = latch();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						entered.release();
						await released.promise;
					});
				},
				...extensions,
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			commandContextActions: {
				waitForIdle: () => harness.session.waitForIdle(),
				newSession: async () => ({ cancelled: false }),
				fork: async () => ({ cancelled: false }),
				navigateTree: async () => ({ cancelled: false }),
				switchSession: async () => ({ cancelled: false }),
				reload: async () => {},
			},
		});
		return { harness, entered, released };
	}

	it("waits through hooks, nested settlement, and the remaining outer deferred turn", async () => {
		const entered = [latch(), latch(), latch()];
		const released = [latch(), latch(), latch()];
		const idleInHooks: boolean[] = [];
		let settled = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async (_event, ctx) => {
						const index = settled++;
						idleInHooks.push(ctx.isIdle());
						if (index === 0) {
							pi.sendUserMessage("first deferred turn");
							pi.sendUserMessage("second deferred turn");
						}
						entered[index].release();
						await released[index].promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("initial"),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
		]);
		const running = harness.session.prompt("initial request");
		try {
			await entered[0].promise;
			let firstReturned = false;
			const waiting = harness.session.waitForIdle().then(() => {
				firstReturned = true;
			});
			await Promise.resolve();
			expect(firstReturned).toBe(false);
			released[0].release();
			await entered[1].promise;
			expect(firstReturned).toBe(false);
			released[1].release();
			await entered[2].promise;
			expect(firstReturned).toBe(false);
			let lateReturned = false;
			const lateWaiting = harness.session.waitForIdle().then(() => {
				lateReturned = true;
			});
			await Promise.resolve();
			expect(lateReturned).toBe(false);
			released[2].release();
			await Promise.all([running, waiting, lateWaiting]);
			expect(idleInHooks).toEqual([true, true, true]);
			expect(getUserTexts(harness)).toEqual(["initial request", "first deferred turn", "second deferred turn"]);
		} finally {
			for (const release of released) release.release();
			await running;
		}
	});

	it("releases idle waiters after a settlement subscriber throws without retaining settlement depth", async () => {
		const { harness, entered, released } = await sessionHeldInSettledHook();
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") throw new Error("settlement subscriber failed");
		});
		harness.setResponses([fauxAssistantMessage("done")]);
		const running = harness.session.prompt("request");
		await entered.promise;
		const waiting = harness.session.waitForIdle();
		released.release();
		await expect(running).rejects.toThrow("settlement subscriber failed");
		await waiting;
		expect(harness.session.isIdle).toBe(true);
		await harness.session.waitForIdle();
	});

	// The settlement runs this command, so a wait for that settlement would never end.
	it("lets a command deferred by a settled hook wait for the turn it starts", async () => {
		const seen: string[][] = [];
		const { harness, entered, released } = await sessionHeldInSettledHook((pi) => {
			pi.registerCommand("ask", {
				description: "Start a turn and wait for it",
				handler: async (_args, ctx) => {
					await ctx.waitForIdle();
					const started = latch();
					const unsubscribe = harness.session.subscribe((event) => {
						if (event.type === "agent_start") started.release();
					});
					pi.sendUserMessage("from the command");
					await started.promise;
					unsubscribe();
					await ctx.waitForIdle();
					seen.push(getAssistantTexts(harness));
				},
			});
		});
		harness.setResponses([fauxAssistantMessage("initial"), fauxAssistantMessage("answer")]);
		const running = harness.session.prompt("initial request");
		await entered.promise;
		await harness.session.prompt("/ask");
		released.release();
		await running;
		expect(seen).toEqual([["initial", "answer"]]);
	});

	// Quit, /new and compaction all start with abort().
	it("does not make abort wait for a settled hook", async () => {
		const { harness, entered, released } = await sessionHeldInSettledHook((pi) => {
			pi.on("agent_settled", async () => {
				await harness.session.abort();
			});
		});
		harness.setResponses([fauxAssistantMessage("done")]);
		const running = harness.session.prompt("request");
		await entered.promise;
		await harness.session.abort();
		released.release();
		await running;
	});

	it("runs the turns a settled hook deferred before a shared host releases the session", async () => {
		const { harness, entered, released } = await sessionHeldInSettledHook((pi) => {
			let first = true;
			pi.on("agent_settled", () => {
				if (first) pi.sendUserMessage("deferred turn");
				first = false;
			});
		});
		const host = new SharedSessionHost();
		const cwd = harness.sessionManager.getCwd();
		await host.register({ clientId: "a", secret: "s", cwd, env: {}, open: async () => harness.session });
		harness.setResponses([fauxAssistantMessage("initial"), fauxAssistantMessage("deferred answer")]);
		const attachment = host.attach({ clientId: "a", secret: "s" });
		const running = attachment.prompt("initial request");
		await entered.promise;
		attachment.detach();
		const releasing = host.unregister("a");
		released.release();
		await Promise.all([running, releasing]);
		expect(getAssistantTexts(harness)).toEqual(["initial", "deferred answer"]);
	});

	// A finished background job wakes a session without the host's prompt(), so nothing else marks it busy.
	it("does not evict a session before the turns its settled hooks deferred are on disk", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-settlement-evict-"));
		roots.push(root);
		const seed = SessionManager.create(root, join(root, "sessions"));
		seed.appendMessage({ role: "user", content: "earlier", timestamp: 0 });
		seed.appendMessage(fauxAssistantMessage("earlier answer"));
		const file = seed.getSessionFile()!;
		const entered = latch();
		const released = latch();
		const lru = new SessionLru({
			maxLive: 1,
			async load(sessionFile) {
				let first = true;
				const harness = await createHarness({
					cwd: root,
					sessionManager: SessionManager.open(sessionFile),
					extensionFactories: [
						(pi) => {
							pi.on("agent_settled", async () => {
								if (!first) return;
								first = false;
								pi.sendUserMessage("deferred turn");
								entered.release();
								await released.promise;
							});
						},
					],
				});
				harnesses.push(harness);
				return { session: harness.session };
			},
		});
		await lru.open(file)({ clientId: "a", cwd: root, env: {} } as Parameters<ReturnType<SessionLru["open"]>>[0]);
		await lru.load(seed.getSessionId());
		const harness = harnesses[0];
		harness.setResponses([fauxAssistantMessage("woken"), fauxAssistantMessage("deferred answer")]);
		const running = harness.session.sendUserMessage("background job finished");
		await entered.promise;
		expect(await lru.evictIdle()).toBe(0);
		released.release();
		await running;
		expect(await lru.evictIdle()).toBe(1);
		expect(JSON.stringify(SessionManager.open(file).getEntries())).toContain("deferred answer");
	});
});
