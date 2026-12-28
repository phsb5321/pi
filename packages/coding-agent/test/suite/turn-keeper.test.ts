/**
 * A shared host that goes away must not cost a seat its turn, and must not cost a pane its place.
 *
 * The end of a host is simulated here by abandoning its session without closing it: the turn record stays, as after
 * SIGKILL. The same cases with real host and relay processes are in the recovery.py script of the W28 evidence folder.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	findCutTurn,
	HOST_RECOVERY_MESSAGE,
	TurnJournal,
	TurnKeeper,
	type TurnRecord,
} from "../../src/core/turn-keeper.ts";
import { RELAY_GOODBYE } from "../../src/modes/shared-host/protocol.ts";
import { buildRelay } from "./fixtures/relay-pane.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

/** What a test opened, closed in the opposite order. */
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const clean of cleanups.splice(0).reverse()) clean();
});

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-turns-"));
	mkdirSync(join(root, "cwd"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

async function until(probe: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!probe()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** One host that loads the seat on `root`'s session file. `prepare` queues the model's answers before recovery starts. */
async function loadSeat(root: string, prepare: (harness: Harness) => void, options: HarnessOptions = {}) {
	const cwd = join(root, "cwd");
	const errors: unknown[] = [];
	const keeper = new TurnKeeper(new TurnJournal(join(root, "turns")), (_clientId, error) => errors.push(error));
	const harness = await createHarness({
		cwd,
		sessionManager: SessionManager.open(join(root, "session.jsonl"), undefined, cwd),
		...options,
	});
	cleanups.push(() => harness.cleanup());
	prepare(harness);
	const recovered = keeper.keep("seat", harness.session)();
	recovered.catch((error: unknown) => errors.push(error));
	return { keeper, harness, errors, recovered };
}

/** A seat whose model has not answered "hello" yet. Leaving it like this stands for a host that is killed. */
async function seatInReply(root: string) {
	const seat = await loadSeat(root, (loading) => loading.setResponses([hang]));
	void seat.harness.session.prompt("hello");
	await until(() => seat.harness.faux.state.callCount === 1, "the first request");
	return seat;
}

/** The next host: loads the seat, would answer with `text`, and has finished its recovery. */
async function nextHost(root: string, text: string, options?: HarnessOptions) {
	const seat = await loadSeat(root, (loading) => loading.setResponses([fauxAssistantMessage(text)]), options);
	await seat.recovered;
	return seat;
}

const record = (root: string): TurnRecord | undefined => new TurnJournal(join(root, "turns")).read("seat");
/** The person's messages in the transcript, which is what the next request is built from. */
const userTexts = (root: string) =>
	SessionManager.open(join(root, "session.jsonl"))
		.getEntries()
		.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
		);
const notes = (harness: Harness) =>
	harness.session.messages
		.filter((message) => message.role === "custom" && message.customType === HOST_RECOVERY_MESSAGE)
		.map(getMessageText);

/** A model request that never ends, as when the host is killed during a reply. */
const hang = () => new Promise<never>(() => {});
const wait = { name: "wait", label: "Wait", description: "Waits", parameters: Type.Object({}) };
const toolUse = () => fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });

/** The `wait` tool with `text` as its result, returned only once `finish()` is called. */
function blockingTool(text: string) {
	let finish!: () => void;
	const running = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const execute = async () => {
		await running;
		return { content: [{ type: "text" as const, text }], details: undefined };
	};
	return { tools: [{ ...wait, execute }], finish };
}

describe("turns across hosts", () => {
	it("keeps no record of a turn that ended", async () => {
		const root = makeRoot();
		const { harness, keeper } = await loadSeat(root, (seat) => seat.setResponses([fauxAssistantMessage("done")]));
		await harness.session.prompt("hello");
		expect(keeper.owes("seat")).toBe(false);
	});

	it("continues a turn that was cut during a reply, and says so", async () => {
		const root = makeRoot();
		const first = await seatInReply(root);
		expect(record(root)).toMatchObject({ inputs: ["hello"] });
		expect(first.keeper.owes("seat")).toBe(true);

		const second = await nextHost(root, "answer");
		expect(second.errors).toEqual([]);
		expect(notes(second.harness)).toEqual([expect.stringContaining("continues from the last saved step")]);
		expect(HOST_RECOVERY_MESSAGE).not.toContain("host");
		expect(notes(second.harness)[0]).not.toContain("host");
		expect(userTexts(root)).toEqual(["hello"]);
		expect(getMessageText(second.harness.session.messages.at(-1))).toBe("answer");
		expect(record(root)).toBeUndefined();
	});

	it("names the tool calls whose results were lost", async () => {
		const root = makeRoot();
		const tools = [{ ...wait, execute: hang }];
		const first = await loadSeat(root, (seat) => seat.setResponses([toolUse()]), { tools });
		void first.harness.session.prompt("hello");
		await until(() => first.harness.session.state.pendingToolCalls.size === 1, "the running tool");

		const second = await nextHost(root, "checked", { tools });
		expect(notes(second.harness)).toEqual([expect.stringContaining("no saved result: wait.")]);
	});

	it("does not continue a turn a second time after two crashes in a row, and quotes what was not sent", async () => {
		const root = makeRoot();
		await seatInReply(root);
		const second = await loadSeat(root, (seat) => seat.setResponses([hang]));
		await until(() => second.harness.faux.state.callCount === 1, "the continued request");
		await second.harness.session.prompt("queued for the turn", { streamingBehavior: "steer" });

		const third = await nextHost(root, "never");
		expect(notes(third.harness).at(-1)).toContain("did not continue the turn a second time");
		expect(notes(third.harness).at(-1)).toContain('Not sent: "queued for the turn".');
		expect(third.harness.faux.state.callCount).toBe(0);
		expect(record(root)).toBeUndefined();
	});

	it("sends a message that the host accepted but had not saved", async () => {
		const root = makeRoot();
		const first = await loadSeat(root, () => {}, {
			extensionFactories: [(pi) => void pi.on("before_agent_start", hang)],
		});
		void first.harness.session.prompt("hello");
		await until(() => record(root) !== undefined, "the record");
		expect(existsSync(join(root, "session.jsonl"))).toBe(false);

		const second = await nextHost(root, "answer");
		expect(second.errors).toEqual([]);
		expect(userTexts(root)).toEqual(["hello"]);
		expect(notes(second.harness)).toEqual([expect.stringContaining("sends your message now")]);
	});

	it("stops a turn after its running step, with the result saved, and continues it without a warning", async () => {
		const root = makeRoot();
		const { tools, finish } = blockingTool("tool result");
		const first = await loadSeat(root, (seat) => seat.setResponses([toolUse(), fauxAssistantMessage("too early")]), {
			tools,
		});
		void first.harness.session.prompt("hello");
		await until(() => first.harness.session.state.pendingToolCalls.size === 1, "the running tool");
		const drained = first.keeper.drain(10_000);
		finish();
		await drained;
		await first.harness.session.waitForIdle();
		expect(first.harness.faux.state.callCount).toBe(1);
		expect(record(root)).toMatchObject({ planned: true });
		expect(readFileSync(join(root, "session.jsonl"), "utf8")).toContain("tool result");

		const second = await nextHost(root, "answer", { tools });
		expect(notes(second.harness)).toHaveLength(1);
		expect(notes(second.harness)[0]).not.toContain("no saved result");
		expect(getMessageText(second.harness.session.messages.at(-1))).toBe("answer");
	});

	it("releases a tool that returns after the drain deadline instead of parking it forever", async () => {
		const root = makeRoot();
		const { tools, finish } = blockingTool("late result");
		const first = await loadSeat(root, (seat) => seat.setResponses([toolUse(), fauxAssistantMessage("too late")]), {
			tools,
		});
		const { session } = first.harness;
		const prompt = session.prompt("hello");
		await until(() => session.state.pendingToolCalls.size === 1, "the running tool");
		await first.keeper.drain(0);
		finish();
		await session.waitForIdle();
		await prompt;
		expect(first.harness.faux.state.callCount).toBe(1);
		expect(record(root)).toMatchObject({ planned: true, inputs: ["hello"] });
		expect(readFileSync(join(root, "session.jsonl"), "utf8")).not.toContain("late result");
	});

	it("cuts a step that is longer than the drain, and leaves no aborted reply behind", async () => {
		const root = makeRoot();
		const first = await seatInReply(root);
		await first.keeper.drain(20);
		expect(record(root)).toMatchObject({ planned: true, inputs: ["hello"] });
		expect(readFileSync(join(root, "session.jsonl"), "utf8")).not.toContain('"role":"assistant"');
	});

	it("does not take a turn that started in this host for a cut one", async () => {
		const root = makeRoot();
		const harness = await createHarness({ sessionManager: SessionManager.open(join(root, "session.jsonl")) });
		cleanups.push(() => harness.cleanup());
		harness.setResponses([hang]);
		const recover = new TurnKeeper(new TurnJournal(join(root, "turns"))).keep("seat", harness.session);
		void harness.session.prompt("typed before the recovery ran");
		await until(() => harness.faux.state.callCount === 1, "the request");
		await recover();
		expect(notes(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(record(root)).toMatchObject({ inputs: ["typed before the recovery ran"] });
	});

	it("leaves a turn alone that another Pi finished meanwhile", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const cut = { sessionId: manager.getSessionId(), after: null, inputs: ["hello"] };
		expect(findCutTurn(manager.getBranch(), cut)).toEqual({ started: true, openCalls: [], unsent: [] });
		manager.appendMessage(fauxAssistantMessage("finished elsewhere"));
		expect(findCutTurn(manager.getBranch(), cut)).toBeUndefined();
	});
});

describe("pi-relay without a host", () => {
	let relay: string;
	let buildDir: string;
	beforeAll(() => {
		({ relay, buildDir } = buildRelay("pi-relay-"));
	}, 120_000);
	afterAll(() => rmSync(buildDir, { recursive: true, force: true }));

	/** A stand-in host that seats every open request and hands each attached relay to `onPane`. */
	function serve(path: string, grant: string, onPane: (pane: Socket) => void, onOpen = (_request: object) => {}) {
		const sockets = new Set<Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.on("error", () => {});
			let line = "";
			let attached = false;
			socket.on("data", (data) => {
				if (attached) return;
				line += data.toString();
				if (!line.includes("\n")) return;
				attached = true;
				if (!line.startsWith("open ")) return onPane(socket);
				onOpen(JSON.parse(line.slice("open ".length)));
				socket.end(`ok ${grant}\n`);
			});
		});
		server.listen(path);
		return () => {
			for (const socket of sockets) socket.destroy();
			server.close();
			rmSync(path, { force: true });
		};
	}

	function start(root: string) {
		const grant = join(root, "grant");
		writeFileSync(grant, "a".repeat(64));
		const path = join(root, "s");
		const open = () => {
			const run = spawn(relay, ["open", path, join(root, "session.jsonl")], { stdio: ["pipe", "pipe", "pipe"] });
			let out = "";
			run.stdout.on("data", (data) => {
				out += data;
			});
			return { run, text: () => out, exit: new Promise<number | null>((resolve) => run.on("exit", resolve)) };
		};
		return { path, grant, open };
	}

	it("waits for the next host and gives it the input typed meanwhile", async () => {
		const { path, grant, open } = start(makeRoot());
		const requests: object[] = [];
		const seen = (request: object) => requests.push(request);
		const stop = serve(path, grant, (pane) => pane.write("\x1b[?2004hfirst screen"), seen);
		const pane = open();
		await until(() => pane.text().includes("first screen"), "the first screen");
		stop();
		await until(() => pane.text().includes("Waiting for it"), "the waiting line");
		expect(pane.text()).not.toContain("host");
		pane.run.stdin.write("typed meanwhile\r");
		let received = "";
		const second = (socket: Socket) => {
			socket.on("data", (data) => {
				received += data.toString("latin1");
			});
			socket.write("\x1b[?2004hsecond screen");
		};
		const stopAgain = serve(path, grant, second, seen);
		await until(() => pane.text().includes("second screen"), "the second screen");
		await until(() => received.includes("typed meanwhile\r"), "the kept input");
		expect(pane.run.exitCode).toBeNull();
		// A pane that a person opens loads its session at once; one that comes back may stay unloaded.
		expect(requests).toEqual([
			expect.not.objectContaining({ unloaded: expect.anything() }),
			expect.objectContaining({ unloaded: true, sessionFile: expect.stringContaining("session.jsonl") }),
		]);
		pane.run.kill();
		stopAgain();
	});

	it("exits 0 on a goodbye, also when it arrives in pieces", async () => {
		const { path, grant, open } = start(makeRoot());
		const stop = serve(path, grant, (pane) => {
			pane.write(`\x1b[?2004hscreen${RELAY_GOODBYE.slice(0, 5)}`);
			setTimeout(() => pane.end(RELAY_GOODBYE.slice(5)), 100);
		});
		expect(await open().exit).toBe(0);
		stop();
	});

	it("leaves with exit code 75 when the person stops waiting", async () => {
		const { path, grant, open } = start(makeRoot());
		const stop = serve(path, grant, (pane) => pane.write("\x1b[?2004hscreen"));
		const pane = open();
		await until(() => pane.text().includes("screen"), "the screen");
		stop();
		await until(() => pane.text().includes("Waiting for it"), "the waiting line");
		pane.run.stdin.write("\x03");
		expect(await pane.exit).toBe(75);
	});
});
