/**
 * The pilot host unloads idle sessions and loads them again on the next input.
 *
 * The danger is whatever a session holds only in memory. Every case here either finds it again after the
 * unload or shows that it kept the session loaded. The host, the opener, the real session plan, the loader
 * and the extensions are the product's own; only the provider is synthetic.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import type { SharedAttachment, SharedClientContext, SharedUiRequest } from "../../src/core/shared-session-host.ts";
import {
	type PilotHost,
	type PilotHostOptions,
	type PilotSeatBinding,
	planPilotSession,
	startPilotHost,
} from "../../src/modes/shared-host/pilot-host.ts";
import { RemoteTerminal } from "../../src/modes/shared-host/presentation.ts";
import { makeTrustedRoot } from "../fixtures/trusted-root.ts";
import { getMessageText } from "./harness.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** What the probe extension reports, and what a test makes it do. jiti evaluates it in this realm. */
interface Probe {
	events: string[];
	/** Its answer to session_before_unload. */
	answer?: { cancel?: boolean; reason?: string };
	onStop?: (pi: { appendEntry(type: string, data: unknown): void }) => void;
}
const realm = globalThis as typeof globalThis & { __unloadProbe?: Probe };

const PROBE = `
const probe = globalThis.__unloadProbe;
export default function (pi) {
	pi.on("session_start", (event) => { probe.events.push("start:" + event.reason); });
	pi.on("session_shutdown", (event) => { probe.events.push("stop:" + event.reason); probe.onStop?.(pi); });
	pi.on("session_before_unload", () => probe.answer);
	pi.registerCommand("probe", { description: "A command of the session", handler: async () => {} });
}
`;
/** Counts in memory and never heard of unloading. */
const SILENT = `
export default function (pi) {
	let count = 0;
	pi.on("agent_end", () => { count++; });
}
`;

describe("shared pilot host: idle sessions are unloaded", () => {
	const undo: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of undo.splice(0).reverse()) await step();
		realm.__unloadProbe = undefined;
	});

	function newRoot(): string {
		const root = makeTrustedRoot("pi-unload-");
		undo.push(() => rmSync(root, { recursive: true, force: true }));
		return root;
	}

	/** A host whose unloading a test triggers itself, unless it asks for a time. */
	async function start(options: Partial<PilotHostOptions> = {}, extension = PROBE, root = newRoot()) {
		const probe: Probe = { events: [] };
		realm.__unloadProbe = probe;
		const at = (name: string) => join(root, name);
		for (const dir of ["agent", "cwd", "sessions", "sock", "scratch"])
			mkdirSync(at(dir), { recursive: true, mode: 0o700 });
		writeFileSync(at("extension.ts"), extension);
		const binding: PilotSeatBinding = { provider: "faux", model: "echo", authorize: () => true };
		const owner = { binding };
		/** The text of every message that the provider got, per call. */
		const requests: string[][] = [];
		const loaded: WeakRef<AgentSession>[] = [];
		/** Weak: a context leads to its session, and a test asks whether a session has left the memory. */
		const contexts: WeakRef<SharedClientContext>[] = [];
		const loads = { now: 0, most: 0 };
		const host = await startPilotHost({
			sessionsDir: at("sessions"),
			socketDir: at("sock"),
			scratchDir: at("scratch"),
			agentDir: at("agent"),
			extensionPaths: [at("extension.ts")],
			resolveSeatBinding: () => owner.binding,
			unloadAfterMs: 3_600_000,
			createModelRuntime: () => fauxRuntime(at("agent"), requests),
			plan: (request, deps) => {
				const inner = planPilotSession(request, deps);
				return {
					...inner,
					create: async (context) => {
						loads.most = Math.max(loads.most, ++loads.now);
						try {
							const session = await inner.create(context);
							loaded.push(new WeakRef(session));
							contexts.push(new WeakRef(context));
							return session;
						} finally {
							loads.now--;
						}
					},
				};
			},
			...options,
		});
		undo.push(() => host.close());
		const open = async (name: string, unloaded?: boolean) => {
			const sessionFile = join(host.sessionsDir, `${name}.jsonl`);
			const attach = async (): Promise<SharedAttachment> => {
				const credentials = await host.opener.open({ sessionFile, cwd: at("cwd"), env: { SEAT: name }, unloaded });
				try {
					return host.host.attach(credentials);
				} finally {
					host.opener.release(credentials.clientId);
				}
			};
			const grant = () => host.opener.open({ sessionFile, cwd: at("cwd"), env: { SEAT: name } });
			const pane = await attach();
			// A seat that comes back unloaded has none yet.
			return { sessionFile, attach, grant, pane, context: contexts.at(-1)?.deref() as SharedClientContext };
		};
		/** The session that is loaded now. */
		const session = () => loaded.at(-1)!.deref()!;
		const seatStatus = () => (host.status() as { seats: Array<{ loaded: boolean; heldBy?: string }> }).seats[0];
		return { host, sessions: host.sessions!, probe, owner, requests, loaded, loads, open, session, seatStatus };
	}

	function entries(file: string): SessionEntry[] {
		const lines = readFileSync(file, "utf8").trimEnd().split("\n");
		return lines.slice(1).map((line) => JSON.parse(line) as SessionEntry);
	}

	/** Nothing may unload now, for a reason that names `why`; `release` ends it. */
	async function heldUntil(host: PilotHost, why: RegExp, release: () => unknown) {
		expect(await host.sessions!.evictIdle()).toBe(0);
		expect(host.sessions!.liveCount).toBe(1);
		const { seats } = host.status() as { seats: Array<{ heldBy?: string }> };
		expect(seats[0].heldBy).toMatch(why);
		await release();
	}

	it("answers the next input as if the session had stayed loaded", async () => {
		const { host, sessions, probe, requests, loaded, open, session, seatStatus } = await start();
		const { pane, attach, sessionFile } = await open("a");
		await pane.prompt("first");
		await pane.command("/thinking high");
		const before = entries(sessionFile);
		expect(seatStatus()).toMatchObject({ loaded: true });

		expect(await sessions.evictIdle()).toBe(1);
		expect(seatStatus()).toMatchObject({ loaded: false });
		expect(probe.events).toEqual(["start:startup", "stop:reload"]);
		for (let i = 0; i < 5; i++) {
			await new Promise((resolve) => setImmediate(resolve));
			gc();
		}
		expect(loaded[0].deref()).toBeUndefined();

		// A pane that attaches now sees the chat and the commands. Looking loads and writes nothing.
		pane.detach();
		const again = await attach();
		expect(again.messages(20).map((message) => getMessageText(message))).toEqual(
			expect.arrayContaining(["first", "echo: first"]),
		);
		expect(again.commands().map((command) => command.name)).toContain("probe");
		expect(sessions.liveCount).toBe(0);
		expect(entries(sessionFile)).toEqual(before);

		await again.prompt("second");
		expect(probe.events).toEqual(["start:startup", "stop:reload", "start:reload"]);
		const after = entries(sessionFile);
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after[before.length].parentId).toBe(before.at(-1)!.id);
		expect(requests.at(-1)).toEqual(expect.arrayContaining(["first", "echo: first", "second"]));
		expect(session().thinkingLevel).toBe("high");
		expect(host.host.isAttached(again.clientId)).toBe(true);
	});

	it("keeps the session while an extension has not let it go", async () => {
		const silent = await start({}, SILENT);
		const { pane } = await silent.open("a");
		await pane.prompt("first");
		// Its counter is not in the transcript, and the host cannot know that.
		await heldUntil(silent.host, /extension\.ts does not handle session_before_unload/, () => {});

		const { host, probe, open } = await start();
		const seat = await open("a");
		await seat.pane.prompt("first");
		probe.answer = { cancel: true, reason: "a wait is armed" };
		await heldUntil(host, /extension\.ts: a wait is armed/, () => {
			probe.answer = undefined;
		});
		expect(await host.sessions!.evictIdle()).toBe(1);
	});

	it("keeps the session while something exists only in its memory", async () => {
		const { host, sessions, requests, open, session } = await start();
		const { pane, sessionFile, context } = await open("a");
		// A new pane has no file yet.
		expect(existsSync(sessionFile)).toBe(false);
		await heldUntil(host, /not on disk/, () => pane.prompt("first"));

		const note = { customType: "note", content: "for the next turn", display: false };
		await session().sendCustomMessage(note, { deliverAs: "nextTurn" });
		await heldUntil(host, /message is queued/, () => pane.prompt("second"));
		expect(requests.at(-1)).toContain("for the next turn");

		session().agent.followUp({ role: "user", content: "queued", timestamp: 0 });
		await heldUntil(host, /message is queued/, () => session().clearQueue());

		const command = session().executeBash("sleep 30");
		await heldUntil(host, /shell command/, () => {
			session().abortBash();
			return command;
		});

		session().setActiveToolsByName(["read"]);
		await heldUntil(host, /tool selection/, () => pane.prompt("third"));

		const asked = new Promise<SharedUiRequest>((resolve) => {
			pane.subscribe((event) => {
				if (event.type === "ui_request") resolve(event.request);
			});
		});
		const answer = context.requestUI({ method: "input", title: "Which one?" });
		const { id } = await asked;
		await heldUntil(host, /question/, () => pane.answer(id, { text: "that one" }));
		expect(await answer).toEqual({ text: "that one" });

		expect(await sessions.evictIdle()).toBe(1);
		await pane.prompt("fourth");
		expect(session().getActiveToolNames()).toEqual(["read"]);
	});

	it("lets go of a seat whose pane is gone, once its turn is done, and opens it again from the file", async () => {
		const { host, probe, loaded, open, requests } = await start({ unloadAfterMs: 0, paneGoneMs: 50 });
		const seats = () => (host.status() as { seats: unknown[] }).seats.length;
		// In its own function, so that this test does not hold the pane, which leads to the session.
		const { attach, sessionFile } = await (async () => {
			const { pane, attach, sessionFile } = await open("a");
			await pane.prompt("first");
			// Longer than the limit, but the pane is there.
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(seats()).toBe(1);

			const running = pane.prompt("slow");
			pane.detach();
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(seats()).toBe(1);
			await running.catch(() => undefined);
			return { attach, sessionFile };
		})();
		await vi.waitFor(() => expect(seats()).toBe(0), 10_000);
		expect(probe.events).toEqual(["start:startup", "stop:quit"]);
		expect(readFileSync(sessionFile, "utf8")).toContain("echo: slow");
		await vi.waitFor(() => {
			gc();
			// Not `toBeUndefined` on the session: a failure would print all of it.
			expect(loaded[0].deref() === undefined).toBe(true);
		}, 10_000);

		const again = await attach();
		await again.prompt("second");
		expect(requests.at(-1)).toEqual(expect.arrayContaining(["first", "echo: slow", "second"]));
	});

	it("loads at most two seats at a time, also when nothing is ever unloaded", async () => {
		const { loads, open } = await start({ unloadAfterMs: 0 });
		const seats = await Promise.all(["a", "b", "c", "d", "e"].map((name) => open(name)));
		expect(seats).toHaveLength(5);
		expect(loads.most).toBeLessThanOrEqual(2);
	});

	it("gives a session back on request, but not while a pane is attached", async () => {
		const { host, open } = await start({ unloadAfterMs: 0 });
		const ask = (line: string) =>
			new Promise<string>((resolve, reject) => {
				let text = "";
				const socket = connect(host.socketPath, () => socket.write(`${line}\n`));
				socket.on("data", (chunk) => {
					text += chunk;
				});
				socket.on("end", () => resolve(text.trim()));
				socket.on("error", reject);
			});
		const { pane, sessionFile, attach } = await open("a");
		await pane.prompt("first");
		const release = `release ${JSON.stringify({ sessionFile })}`;
		expect(await ask(release)).toBe("refused a pane is attached");
		pane.detach();
		// A pane that asks during the release waits for it and gets a new seat.
		const [answer, again] = await Promise.all([ask(release), new Promise((r) => setTimeout(r, 5)).then(attach)]);
		expect(answer).toMatch(/^ok$|^refused a pane is /);
		await again.prompt("second");
		again.detach();
		expect(await ask(release)).toBe("ok");
		expect((host.status() as { seats: unknown[] }).seats).toEqual([]);
		// It is not here any more, which is what the caller wants.
		expect(await ask(release)).toBe("ok");
		expect(await ask("release {}")).toBe("refused release request needs sessionFile");
		expect(await ask("release x")).toBe("refused malformed release request");
	});

	it("never unloads a running turn, and takes input that arrives during an unload", async () => {
		const { sessions, probe, open } = await start();
		const { pane } = await open("a");
		await pane.prompt("first");
		const running = pane.prompt("slow");
		expect(await sessions.evictIdle()).toBe(0);
		await running;

		// The extension is asked, and a prompt comes in before it has answered.
		const [evicted] = await Promise.all([sessions.evictIdle(), pane.prompt("during the question")]);
		expect(evicted).toBe(0);
		// Its shutdown runs, and a prompt comes in before it has ended.
		probe.onStop = () => {
			probe.onStop = undefined;
			void pane.prompt("during the unload").then(() => probe.events.push("answered"));
		};
		expect(await sessions.evictIdle()).toBe(1);
		await vi.waitFor(() => expect(probe.events).toContain("answered"), { timeout: 30_000 });
	});

	it("keeps the draft of the pane, attached or not", async () => {
		const { sessions, open } = await start();
		const { pane, attach, sessionFile } = await open("a");
		await pane.prompt("first");
		const sent = () =>
			entries(sessionFile).flatMap((entry) =>
				entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
			);
		const terminal = new RemoteTerminal(() => {}, 80, 24);
		const screen = pane.present!(terminal, () => {});
		terminal.input("half a thought");
		// Typing counts as use for a moment.
		await vi.waitFor(async () => expect(await sessions.evictIdle()).toBe(1), { timeout: 30_000 });
		terminal.input(", finished\r");
		await vi.waitFor(() => expect(sent()).toContain("half a thought, finished"), { timeout: 30_000 });
		await vi.waitFor(async () => expect(await sessions.evictIdle()).toBe(1), { timeout: 30_000 });

		terminal.input("typed before the pane went");
		await vi.waitFor(() => {
			screen.stop();
			pane.detach();
		});
		const next = await attach();
		const nextTerminal = new RemoteTerminal(() => {}, 80, 24);
		const nextScreen = next.present!(nextTerminal, () => {});
		undo.push(() => nextScreen.stop());
		nextTerminal.input("\r");
		await vi.waitFor(() => expect(sent()).toContain("typed before the pane went"), { timeout: 30_000 });
	});

	it("loads again after an extension saved its state at shutdown, and after /reload", async () => {
		const { sessions, probe, open, requests } = await start();
		const { pane, sessionFile } = await open("a");
		await pane.prompt("1");
		probe.onStop = (pi) => pi.appendEntry("probe-state", { saved: true });
		// What the handler wrote is ours: it must not look like another writer.
		for (const text of ["2", "3"]) {
			expect(await sessions.evictIdle()).toBe(1);
			expect(entries(sessionFile).at(-1)).toMatchObject({ type: "custom", customType: "probe-state" });
			await pane.prompt(text);
		}
		await pane.command("/reload");
		await pane.prompt("4");
		expect(await sessions.evictIdle()).toBe(1);
		await pane.prompt("5");
		expect(requests.at(-1)).toEqual(expect.arrayContaining(["1", "2", "3", "4", "5"]));
	});

	it("unloads by time and by number", async () => {
		const timed = await start({ unloadAfterMs: 300 });
		const { pane } = await timed.open("a");
		await pane.prompt("first");
		expect(timed.sessions.liveCount).toBe(1);
		await vi.waitFor(() => expect(timed.sessions.liveCount).toBe(0), { timeout: 30_000 });
		await pane.prompt("second");

		const bounded = await start({ maxLoaded: 1 });
		const a = await bounded.open("a");
		await a.pane.prompt("first");
		const b = await bounded.open("b");
		expect(bounded.sessions.liveCount).toBe(1);
		await b.pane.prompt("first");
		// B leaves while A loads: B's extensions stop in B's scope, not in A's.
		await a.pane.prompt("second");
		expect(bounded.sessions.record(b.pane.sessionId)?.live).toBe(false);
		await b.pane.prompt("second");

		// Seats that wake together unload the surplus once, not each other.
		const crowd = await start({ maxLoaded: 3 });
		const seats = [];
		for (const name of ["a", "b", "c", "d", "e", "f"]) {
			seats.push(await crowd.open(name));
			await seats.at(-1)!.pane.prompt("first");
		}
		expect(crowd.sessions.liveCount).toBe(3);
		const woken = seats.slice(0, 3);
		await Promise.all(woken.map(({ pane }) => pane.prompt("together")));
		expect(woken.map(({ pane }) => crowd.sessions.record(pane.sessionId)?.live)).toEqual([true, true, true]);
		expect(crowd.sessions.liveCount).toBe(3);

		const off = await start({ unloadAfterMs: 0 });
		expect(off.host.sessions).toBeUndefined();
		await (await off.open("a")).pane.prompt("first");
	});

	it("brings a seat back unloaded after the host restarted", async () => {
		const root = newRoot();
		const before = await start({}, PROBE, root);
		const seat = await before.open("a");
		await seat.pane.prompt("first");
		const written = entries(seat.sessionFile);
		await before.host.close();

		const { host, sessions, probe, owner, loaded, open, requests, seatStatus } = await start({}, PROBE, root);
		const { pane, sessionFile } = await open("a", true);
		expect(pane.messages(20).map((message) => getMessageText(message))).toEqual(
			expect.arrayContaining(["first", "echo: first"]),
		);
		expect(seatStatus()).toMatchObject({ loaded: false });
		expect(loaded).toHaveLength(0);
		expect(probe.events).toEqual([]);
		expect(entries(sessionFile)).toEqual(written);

		await pane.prompt("second");
		expect(probe.events).toEqual(["start:resume"]);
		expect(requests.at(-1)).toEqual(expect.arrayContaining(["first", "echo: first", "second"]));
		expect(await sessions.evictIdle()).toBe(1);
		await pane.prompt("third");

		// A pane without a transcript has nothing to come back to: it opens as always.
		await open("new", true);
		expect(loaded).toHaveLength(3);
		// The owner is asked although nothing is built.
		const assigned = owner.binding;
		owner.binding = undefined as unknown as PilotSeatBinding;
		writeFileSync(join(host.sessionsDir, "b.jsonl"), readFileSync(sessionFile, "utf8"));
		await expect(open("b", true)).rejects.toThrow(/no owner binding/);
		owner.binding = assigned;
	});

	it("wakes into Pi's editor after a restart and delivers text typed during the next turn", async () => {
		const root = newRoot();
		const before = await start({}, PROBE, root);
		await (await before.open("a")).pane.prompt("first");
		await before.host.close();

		const { open, sessions, requests, session } = await start({}, PROBE, root);
		const { pane } = await open("a", true);
		let output = "";
		const terminal = new RemoteTerminal(
			(data) => {
				output += data;
			},
			100,
			30,
		);
		const screen = pane.present!(terminal, () => {});
		undo.push(() => screen.stop());
		expect(output).toContain("echo: first");
		expect(sessions.liveCount).toBe(0);

		terminal.input("slow\r");
		await vi.waitFor(() => expect(requests[0]?.at(-1)).toBe("slow"), { timeout: 30_000 });
		expect(session().isStreaming).toBe(true);
		terminal.input("during the turn\r");
		await vi.waitFor(() => expect(requests[1]?.at(-1)).toBe("during the turn"), { timeout: 30_000 });
		await session().waitForIdle();
		expect(requests).toHaveLength(2);
		expect(output).not.toMatch(/seat is asleep|waking this seat|shared host|hosted seat/i);
	});

	it("loads at most two seats at once, and every seat gets its turn", async () => {
		const { sessions, loads, open, requests } = await start();
		const names = ["a", "b", "c", "d", "e"];
		const seats = await Promise.all(names.map((name) => open(name)));
		expect(loads).toEqual({ now: 0, most: 2 });
		for (const { pane } of seats) await pane.prompt("first");
		expect(await sessions.evictIdle()).toBe(5);
		await Promise.all(seats.map(({ pane }, index) => pane.prompt(`woken ${names[index]}`)));
		expect(loads).toEqual({ now: 0, most: 2 });
		for (const name of names) expect(requests.flat()).toContain(`woken ${name}`);
	});

	it("asks the owner again before an unloaded seat attaches or loads", async () => {
		let allowed = true;
		const { host, sessions, owner, open, requests } = await start();
		owner.binding = { ...owner.binding, authorize: () => allowed };
		const { pane, attach, grant } = await open("a");
		await pane.prompt("first");
		expect(await sessions.evictIdle()).toBe(1);
		const assigned = owner.binding;
		const calls = requests.length;

		owner.binding = { ...assigned, model: "other" };
		await expect(pane.prompt("on another model")).rejects.toThrow(/assignment changed/);
		pane.detach();
		await expect(attach()).rejects.toThrow(/assignment changed/);
		owner.binding = { ...assigned, authorize: () => false };
		await expect(attach()).rejects.toThrow(/refused by current owner/);
		// The grant was issued before the owner changed its mind.
		owner.binding = assigned;
		const credentials = await grant();
		allowed = false;
		expect(() => host.host.attach(credentials)).toThrow(/refused by current owner/);
		allowed = true;
		host.opener.release(credentials.clientId);
		expect(sessions.liveCount).toBe(0);
		expect(requests).toHaveLength(calls);

		// A refused load leaves the seat usable.
		owner.binding = assigned;
		const again = await attach();
		await again.prompt("second");
		expect(requests.at(-1)).toEqual(expect.arrayContaining(["first", "second"]));
	});
});

/** A runtime with one synthetic provider that echoes the prompt; "slow" takes a moment. */
async function fauxRuntime(agentDir: string, requests: string[][]): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	const faux = registerFauxProvider({
		models: [
			{ id: "echo", reasoning: true },
			{ id: "other", reasoning: true },
		],
	});
	const inner = getApiProvider(faux.api)!;
	const step: FauxResponseFactory = async (context) => {
		const texts = context.messages.map((message) => getMessageText(message));
		requests.push(texts);
		const asked = context.messages.findLast((message) => message.role === "user");
		const text = asked ? getMessageText(asked) : "";
		if (text === "slow") await new Promise((resolve) => setTimeout(resolve, 500));
		return fauxAssistantMessage(`echo: ${text}`);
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
		"unload-test",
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
