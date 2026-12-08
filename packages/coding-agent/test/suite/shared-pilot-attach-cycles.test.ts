/**
 * RAM-29 — repeated attach/detach/reload cycles on one hosted session, with retained-reference and
 * process-tree regression checks.
 *
 * One seat, one host process, N cycles. Every cycle:
 *   attach (a real relay pane in a pty) -> one turn -> `/reload` -> detach (the relay is killed)
 * and after every cycle the test asserts that the session identity and the transcript prefix are
 * unchanged, that no relay process and no host child process survives, and that the entry ids stay
 * unique. Two heap snapshots of the HOST process (after the first cycle and after the last one, each
 * taken after a forced GC) give the retained-reference delta per constructor.
 *
 * Why the reload is an extension command: the shared host has no control command for it (see
 * fixtures/cycle-reload-command.ts). The fixture is test-only; the authority is the suite's test-only
 * faux authority and no provider call leaves the process.
 *
 * Env:
 *   RAM29_CYCLES  number of cycles (default 5)
 *   RAM29_REPORT  path of a JSON report with every measured number (optional)
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	control,
	entryIds,
	hostArgs,
	makeRoot,
	makeSeat,
	PACKAGE_ROOT,
	Pane,
	pi,
	readEntries,
	relayArgs,
	running,
	type Seat,
	sessionFileFor,
	sleep,
	type Status,
	waitUntil,
} from "./fixtures/shared-pilot-fixture.ts";

// A host start, N real panes with a turn and a reload each, and two heap snapshots of the host.
vi.setConfig({ testTimeout: 900_000, hookTimeout: 180_000 });

const CYCLES = Number(process.env.RAM29_CYCLES ?? 5);
const RELOAD_EXTENSION = join(PACKAGE_ROOT, "test", "suite", "fixtures", "cycle-reload-command.ts");
/** Per-attachment and per-pane objects: none may survive a detach. */
const PER_ATTACHMENT = [
	"RemoteTerminal",
	"BoundedOutput",
	"TuiMainScreen",
	"Editor",
	"StdinBuffer",
	"AssistantMessageComponent",
	"UserMessageComponent",
	"Container",
	"Text",
	"Socket",
];
/** Whole-host objects: reported, and expected to stay at one instance. */
const PER_HOST = ["SharedSessionHost", "AgentSession", "SessionManager", "ExtensionRunner", "Server"];
/** A gross leak guard on the whole heap; the per-class assertions are the exact ones. */
const MAX_TOTAL_NODE_GROWTH = 25_000;

// ---------------------------------------------------------------------------------------------
// The host's inspector: the only way to read retained references out of another process.
// ---------------------------------------------------------------------------------------------

class Inspector {
	private readonly socket: WebSocket;
	private nextId = 0;
	private readonly pending = new Map<number, (message: Record<string, unknown>) => void>();
	private chunks: string[] = [];

	private constructor(socket: WebSocket) {
		this.socket = socket;
		this.socket.addEventListener("message", (event) => {
			const message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as {
				id?: number;
				method?: string;
				result?: unknown;
				params?: { chunk?: string };
			};
			if (message.id !== undefined) {
				const resolve = this.pending.get(message.id);
				this.pending.delete(message.id);
				resolve?.(message as Record<string, unknown>);
				return;
			}
			if (message.method === "HeapProfiler.addHeapSnapshotChunk" && message.params?.chunk)
				this.chunks.push(message.params.chunk);
		});
	}

	static async connect(url: string): Promise<Inspector> {
		const socket = new WebSocket(url);
		await new Promise<void>((resolve, reject) => {
			socket.addEventListener("open", () => resolve());
			socket.addEventListener("error", () => reject(new Error(`inspector refused ${url}`)));
		});
		const inspector = new Inspector(socket);
		await inspector.send("Runtime.enable");
		return inspector;
	}

	send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		return new Promise((resolve) => {
			const id = ++this.nextId;
			this.pending.set(id, resolve);
			this.socket.send(JSON.stringify({ id, method, params }));
		});
	}

	async evaluate<T>(expression: string): Promise<T> {
		const message = await this.send("Runtime.evaluate", { expression, returnByValue: true });
		const result = (message.result as { result?: { value?: T }; exceptionDetails?: { text?: string } }) ?? {};
		if (result.exceptionDetails) throw new Error(`host evaluate failed: ${result.exceptionDetails.text}`);
		return result.result?.value as T;
	}

	/** Instances per constructor name, after a forced GC. */
	async heapCounts(): Promise<{ total: number; byName: Map<string, number> }> {
		this.chunks = [];
		await this.send("HeapProfiler.enable");
		await this.send("HeapProfiler.collectGarbage");
		// The response arrives after the last chunk.
		await this.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
		const text = this.chunks.join("");
		this.chunks = [];
		const fieldsAt = text.indexOf('"node_fields":[');
		const fieldsEnd = text.indexOf("]", fieldsAt);
		const fields = JSON.parse(text.slice(fieldsAt + 15, fieldsEnd + 1)) as string[];
		const per = fields.length;
		const nameField = fields.indexOf("name");
		const nodesAt = text.indexOf('"nodes":[');
		const edgesAt = text.indexOf('],"edges"');
		const stringsAt = text.indexOf('"strings":[');
		const nodes = text.slice(nodesAt + 9, edgesAt);
		const byIndex = new Map<number, number>();
		let field = 0;
		let name = 0;
		let total = 0;
		const number = /-?\d+/g;
		let match: RegExpExecArray | null;
		while ((match = number.exec(nodes)) !== null) {
			if (field === nameField) name = Number(match[0]);
			field++;
			if (field === per) {
				byIndex.set(name, (byIndex.get(name) ?? 0) + 1);
				total++;
				field = 0;
			}
		}
		const strings = JSON.parse(text.slice(stringsAt + 11, text.lastIndexOf("]"))) as string[];
		const byName = new Map<string, number>();
		for (const [index, count] of byIndex) byName.set(strings[index] ?? `#${index}`, count);
		return { total, byName };
	}

	close(): void {
		this.socket.close();
	}
}

// ---------------------------------------------------------------------------------------------
// Process tree
// ---------------------------------------------------------------------------------------------

function processTree(rootPid: number): number[] {
	const children = new Map<number, number[]>();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
			const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
			const list = children.get(ppid) ?? [];
			list.push(Number(entry));
			children.set(ppid, list);
		} catch {
			// The process ended while the tree was read.
		}
	}
	const found: number[] = [];
	const todo = [rootPid];
	while (todo.length > 0) {
		const pid = todo.pop() as number;
		for (const child of children.get(pid) ?? []) {
			found.push(child);
			todo.push(child);
		}
	}
	return found.sort((a, b) => a - b);
}

/** Every pid whose command line contains `needle`. */
function processesMatching(needle: string): number[] {
	const found: number[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			if (readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ").includes(needle))
				found.push(Number(entry));
		} catch {
			// Gone.
		}
	}
	return found.sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------
// A host with an inspector and the reload receipt path in its environment
// ---------------------------------------------------------------------------------------------

async function startCycleHost(seat: Seat, extraEnv: Record<string, string>) {
	const socketPath = join(seat.socketDir, "host.sock");
	const start = pi(
		hostArgs(seat, { faux: true, extensions: "launcher", extensionPaths: [RELOAD_EXTENSION] }),
		seat.env({ ...extraEnv, NODE_OPTIONS: "--inspect=0" }),
		seat.cwd,
	);
	if (start.code !== 0) throw new Error(`pi shared-host exited ${start.code}:\n${start.stdout}${start.stderr}`);
	const status = async () => JSON.parse(await control(socketPath, "status")) as Status;
	let owner: number | undefined;
	const pid = async () => {
		if (owner === undefined) owner = (await status()).pid;
		return owner;
	};
	const inspectorUrl = async () => {
		const log = readFileSync(join(seat.socketDir, "host.log"), "utf8");
		const urls = [...log.matchAll(/Debugger listening on (ws:\/\/\S+)/g)].map((match) => match[1]);
		const hostPid = await pid();
		for (const url of urls.reverse()) {
			const inspector = await Inspector.connect(url).catch(() => undefined);
			if (!inspector) continue;
			const candidate = await inspector.evaluate<number>("process.pid").catch(() => -1);
			if (candidate === hostPid) return { url, inspector };
			inspector.close();
		}
		throw new Error(`no inspector for host pid ${hostPid} in ${urls.length} debugger lines`);
	};
	return {
		socketPath,
		status,
		pid,
		inspectorUrl,
		stop: async () => {
			const ownerPid = await pid().catch(() => undefined);
			if (ownerPid === undefined) return;
			try {
				process.kill(ownerPid, "SIGTERM");
			} catch {
				// Already gone.
			}
			await waitUntil(() => !running(ownerPid), `host ${ownerPid} to exit`);
		},
	};
}

describe("shared pilot attach cycles: attach, turn, reload and detach retain nothing", () => {
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	it(`runs ${CYCLES} cycles on one session and reports the deltas`, async () => {
		const root = makeRoot();
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const seat = makeSeat(root, "a");
		const file = sessionFileFor(seat, "66666666-6666-4666-8666-666666666666");
		const receiptPath = join(root, "session-start-receipts.txt");
		const host = await startCycleHost(seat, { RAM29_RECEIPT: receiptPath });
		cleanups.push(() => host.stop());
		const receipts = () =>
			readFileSync(receiptPath, "utf8")
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);

		// ---- cycle 1: the session does not exist yet, so the first pane seats it --------------------
		const durations: number[] = [];
		const relaySurvivors: number[][] = [];
		const hostChildrenBefore: number[][] = [];
		const hostChildrenAfter: number[][] = [];
		let sessionId = "";
		let prefixIds: string[] = [];
		let header = "";
		let baseline: { total: number; byName: Map<string, number>; rss: number } | undefined;
		let inspector: Inspector | undefined;

		for (let cycle = 1; cycle <= CYCLES; cycle++) {
			const started = Date.now();
			const pane = new Pane(relayArgs(host.socketPath, file), seat.env({}), { cwd: seat.cwd });
			cleanups.push(() => pane.close());
			await pane.waitFor("shared session");
			if (cycle === 1) {
				sessionId = (await host.status()).seats[0].sessionId;
				await pane.waitFor(`shared session ${sessionId}`);
			} else {
				// A reattach redraws the chat: the previous cycle's turn is on the screen.
				await pane.waitFor(`echo: cycle ${cycle - 1}`);
			}
			const hostPid = await host.pid();
			hostChildrenBefore.push(processTree(hostPid));

			await pane.type(`cycle ${cycle}`);
			await pane.waitFor(`echo: cycle ${cycle}`);
			await waitUntil(
				() => readFileSync(file, "utf8").includes(`echo: cycle ${cycle}`),
				`turn ${cycle} on disk`,
			);

			// The reload: a pane command, executed by the host session.
			const reloadsBefore = receipts().filter((reason) => reason === "reload").length;
			await sleep(300);
			await pane.type("/reload");
			await waitUntil(
				() => receipts().filter((reason) => reason === "reload").length === reloadsBefore + 1,
				`reload receipt ${cycle}`,
				60_000,
			);

			// The detach: the relay is killed, the session stays in the host.
			pane.kill();
			expect(await pane.exited).toBe(128 + 9);
			await waitUntil(async () => (await host.status()).seats[0]?.attached === false, `detach ${cycle}`);
			hostChildrenAfter.push(processTree(hostPid));
			relaySurvivors.push(processesMatching(host.socketPath));
			durations.push(Date.now() - started);

			// Identity and transcript invariants.
			const status = await host.status();
			expect(status.seats).toHaveLength(1);
			expect(status.seats[0].sessionId).toBe(sessionId);
			const ids = entryIds(file);
			expect(new Set(ids).size).toBe(ids.length);
			if (cycle === 1) {
				prefixIds = ids;
				header = readFileSync(file, "utf8").split("\n")[0];
			} else {
				expect(ids.slice(0, prefixIds.length)).toEqual(prefixIds);
				expect(readFileSync(file, "utf8").split("\n")[0]).toBe(header);
				expect(ids.length).toBeGreaterThan(prefixIds.length);
			}
			expect(readEntries(file).some((entry) => entry.type === "session")).toBe(true);

			// The retained-reference probe: baseline after the first cycle, final after the last one.
			if (cycle === 1 || cycle === CYCLES) {
				if (!inspector) {
					const found = await host.inspectorUrl();
					inspector = found.inspector;
					cleanups.push(() => inspector?.close());
				}
				const counts = await inspector.heapCounts();
				const rss = await inspector.evaluate<number>("process.memoryUsage().rss");
				if (cycle === 1) baseline = { ...counts, rss };
				else {
					const before = baseline as { total: number; byName: Map<string, number>; rss: number };
					const deltas = new Map<string, number>();
					for (const name of new Set([...before.byName.keys(), ...counts.byName.keys()])) {
						const delta = (counts.byName.get(name) ?? 0) - (before.byName.get(name) ?? 0);
						if (delta !== 0) deltas.set(name, delta);
					}
					const report = {
						cycles: CYCLES,
						durationsMs: durations,
						sessionId,
						entriesAfterFirstCycle: prefixIds.length,
						entriesAfterLastCycle: entryIds(file).length,
						receipts: receipts(),
						processTree: {
							hostChildrenBeforeEachCycle: hostChildrenBefore,
							hostChildrenAfterEachCycle: hostChildrenAfter,
							relayProcessesAfterEachCycle: relaySurvivors,
						},
						retained: {
							totalNodesBefore: before.total,
							totalNodesAfter: counts.total,
							totalNodesDelta: counts.total - before.total,
							hostRssBefore: before.rss,
							hostRssAfter: rss,
							perAttachment: Object.fromEntries(
								PER_ATTACHMENT.map((name) => [name, counts.byName.get(name) ?? 0]),
							),
							perAttachmentBefore: Object.fromEntries(
								PER_ATTACHMENT.map((name) => [name, before.byName.get(name) ?? 0]),
							),
							perHost: Object.fromEntries(PER_HOST.map((name) => [name, counts.byName.get(name) ?? 0])),
							changed: Object.fromEntries([...deltas.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)),
						},
					};
					if (process.env.RAM29_REPORT) writeFileSync(process.env.RAM29_REPORT, `${JSON.stringify(report, null, 1)}\n`);
					console.log(JSON.stringify(report, null, 1));

					// Nothing of a pane may survive its detach.
					for (const name of PER_ATTACHMENT) {
						expect({ name, count: counts.byName.get(name) ?? 0 }, `${name} retained after ${CYCLES} cycles`).toEqual({
							name,
							count: before.byName.get(name) ?? 0,
						});
					}
					expect(counts.total - before.total).toBeLessThanOrEqual(MAX_TOTAL_NODE_GROWTH);
				}
			}
		}

		// One session start (the seat) and one reload per cycle.
		expect(receipts().filter((reason) => reason === "reload")).toHaveLength(CYCLES);
		expect(receipts().filter((reason) => reason === "startup")).toHaveLength(1);
		// No host child and no relay process survives a cycle.
		for (const [index, children] of hostChildrenAfter.entries()) {
			expect(children, `host children after cycle ${index + 1}`).toEqual([]);
		}
		for (const [index, survivors] of relaySurvivors.entries()) {
			expect(survivors, `relay processes after cycle ${index + 1}`).toEqual([]);
		}
	});
});
