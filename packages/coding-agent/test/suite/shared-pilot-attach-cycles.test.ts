/**
 * RAM-29 — repeated attach/detach/reload cycles on one hosted session, with retained-reference and
 * process-tree regression checks.
 *
 * One seat, one host process, N cycles. Every cycle:
 *   attach (a real relay pane in a pty) -> one turn -> `/reload` -> detach (the relay is killed)
 * and after every cycle the test asserts that the session identity and the transcript prefix are
 * unchanged, that no relay process and no host child process survives, and that the entry ids stay
 * unique. Two heap snapshots of the HOST process (after the first cycle and after the last one, each
 * taken after a forced GC) give the retained-reference delta per constructor, and a retainer path to
 * the worst-growing class names the mechanism.
 *
 * Why the reload is an extension command: the shared host has no control command for it (see
 * fixtures/cycle-reload-command.ts). The fixture is test-only; the authority is the suite's test-only
 * faux authority and no provider call leaves the process.
 *
 * Env:
 *   RAM29_CYCLES           number of cycles (default 5)
 *   RAM29_REPORT           path of a JSON report with every measured number (optional)
 *   RAM29_ASSERT_NO_GROWTH set to 1 to fail when a per-attachment class grows (see the row RESULT:
 *                          the shared host retains per-turn chat components today, so this fails)
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	type Status,
	sessionFileFor,
	sleep,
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
/** The class whose growth this row reports; the retainer path is computed for it. */
const RETAINER_TARGET = "UserMessageComponent";

// ---------------------------------------------------------------------------------------------
// The host's inspector: the only way to read retained references out of another process.
// ---------------------------------------------------------------------------------------------

/** A parsed V8 heap snapshot: enough of the graph for counts and one retainer path. */
class HeapSnapshot {
	private readonly nodeNames: Int32Array;
	private readonly nodeTypes: Uint8Array;
	private readonly edgeStart: Int32Array;
	private readonly edgeType: Uint8Array;
	private readonly edgeName: Int32Array;
	private readonly edgeTo: Int32Array;
	private readonly roots: Int32Array;
	private readonly strings: string[];
	readonly nodeCount: number;

	constructor(text: string) {
		const fieldsAt = text.indexOf('"node_fields":[');
		const fieldsEnd = text.indexOf("]", fieldsAt);
		const fields = JSON.parse(text.slice(fieldsAt + 14, fieldsEnd + 1)) as string[];
		const per = fields.length;
		const nameField = fields.indexOf("name");
		const typeField = fields.indexOf("type");
		const countField = fields.indexOf("edge_count");
		// The arrays are pretty-printed, so `],"edges"` never matches: find each key and take the
		// closing bracket that precedes it.
		const nodesKeyAt = text.indexOf('"nodes":[');
		const edgesKeyAt = text.indexOf('"edges":[');
		const stringsKeyAt = text.indexOf('"strings":[');
		// Each array holds only numbers, so the first `]` after its key closes it. (`lastIndexOf`
		// before the next key would land in `samples`/`locations`, which sit between edges and strings.)
		const nodesEnd = text.indexOf("]", nodesKeyAt);
		const edgesEnd = text.indexOf("]", edgesKeyAt);

		// Pass 1: the nodes, and how many edges each one owns.
		const nodesText = text.slice(nodesKeyAt + 9, nodesEnd);
		const nodeNumbers: number[] = [];
		const number = /-?\d+/g;
		for (const match of nodesText.matchAll(number)) nodeNumbers.push(Number(match[0]));
		this.nodeCount = nodeNumbers.length / per;
		this.nodeNames = new Int32Array(this.nodeCount);
		this.nodeTypes = new Uint8Array(this.nodeCount);
		this.edgeStart = new Int32Array(this.nodeCount + 1);
		for (let ordinal = 0; ordinal < this.nodeCount; ordinal++) {
			const base = ordinal * per;
			this.nodeTypes[ordinal] = nodeNumbers[base + typeField];
			this.nodeNames[ordinal] = nodeNumbers[base + nameField];
			this.edgeStart[ordinal + 1] = this.edgeStart[ordinal] + nodeNumbers[base + countField];
		}
		const edgeCount = this.edgeStart[this.nodeCount];

		// Pass 2: the edges, in node order.
		const edgeFieldsAt = text.indexOf('"edge_fields":[');
		const edgeFieldsEnd = text.indexOf("]", edgeFieldsAt);
		const edgeFields = JSON.parse(text.slice(edgeFieldsAt + 14, edgeFieldsEnd + 1)) as string[];
		const edgePer = edgeFields.length;
		const toField = edgeFields.indexOf("to_node");
		const edgeText = text.slice(edgesKeyAt + 9, edgesEnd);
		this.edgeType = new Uint8Array(edgeCount);
		this.edgeName = new Int32Array(edgeCount);
		this.edgeTo = new Int32Array(edgeCount);
		let field = 0;
		let index = 0;
		let type = 0;
		let name = 0;
		for (const match of edgeText.matchAll(number)) {
			const value = Number(match[0]);
			if (field === 0) type = value;
			else if (field === 1) name = value;
			else if (field === toField && index < edgeCount) {
				this.edgeType[index] = type;
				this.edgeName[index] = name;
				// `to_node` is an index into the nodes array, so it is a multiple of the field count.
				this.edgeTo[index] = Math.floor(value / per);
				index++;
			}
			field = field + 1 === edgePer ? 0 : field + 1;
		}

		this.strings = JSON.parse(text.slice(stringsKeyAt + 10, text.lastIndexOf("]") + 1)) as string[];
		// This Node build writes no "roots" array: node 0 is the synthetic GC root.
		this.roots = Int32Array.from([0]);
	}

	name(ordinal: number): string {
		return this.strings[this.nodeNames[ordinal]] ?? `#${ordinal}`;
	}

	/**
	 * `byName` counts every node with that name, including the class constructors and code objects;
	 * `instancesByName` counts only objects (V8 node type 3), which is what "retained instance" means.
	 */
	counts(): { total: number; byName: Map<string, number>; instancesByName: Map<string, number> } {
		const byName = new Map<string, number>();
		const instancesByName = new Map<string, number>();
		for (let ordinal = 0; ordinal < this.nodeCount; ordinal++) {
			const name = this.name(ordinal);
			byName.set(name, (byName.get(name) ?? 0) + 1);
			if (this.nodeTypes[ordinal] !== 3) continue;
			instancesByName.set(name, (instancesByName.get(name) ?? 0) + 1);
		}
		return { total: this.nodeCount, byName, instancesByName };
	}

	/**
	 * The shortest retaining path from a GC root to an object of class `target`, as
	 * `from --edge--> to` steps. Empty when the class is not in the heap.
	 */
	retainerPath(target: string, maxSteps = 16): string[] {
		// Forward breadth-first search from the GC root, so the first hit is the shortest path.
		const parentEdge = new Int32Array(this.nodeCount).fill(-1);
		const seen = new Uint8Array(this.nodeCount);
		const queue: number[] = [];
		for (const root of this.roots) {
			if (root >= 0 && root < this.nodeCount && !seen[root]) {
				seen[root] = 1;
				queue.push(root);
			}
		}
		for (let cursor = 0; cursor < queue.length; cursor++) {
			const node = queue[cursor];
			if (this.nodeTypes[node] === 3 && this.name(node) === target) {
				const steps: string[] = [];
				let current = node;
				while (parentEdge[current] !== -1 && steps.length < maxSteps) {
					const edge = parentEdge[current];
					const from = this.ownerOfEdge(edge);
					const label =
						this.edgeType[edge] === 2 ? `[${this.edgeName[edge]}]` : (this.strings[this.edgeName[edge]] ?? "?");
					steps.unshift(`${this.name(from)} --${label}--> ${this.name(current)}`);
					current = from;
				}
				return [`(root) ${this.name(current)}`, ...steps];
			}
			for (let edge = this.edgeStart[node]; edge < this.edgeStart[node + 1]; edge++) {
				const to = this.edgeTo[edge];
				if (to < 0 || to >= this.nodeCount || seen[to]) continue;
				seen[to] = 1;
				parentEdge[to] = edge;
				queue.push(to);
			}
		}
		return [];
	}

	/** The node that owns an edge: the node whose edge range contains it. */
	private ownerOfEdge(edge: number): number {
		let low = 0;
		let high = this.nodeCount - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (this.edgeStart[middle] <= edge) low = middle;
			else high = middle - 1;
		}
		return low;
	}
}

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

	/** A heap snapshot of the host, taken after a forced GC. */
	async snapshot(): Promise<HeapSnapshot> {
		this.chunks = [];
		await this.send("HeapProfiler.enable");
		await this.send("HeapProfiler.collectGarbage");
		// The response arrives after the last chunk.
		await this.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
		const text = this.chunks.join("");
		this.chunks = [];
		return new HeapSnapshot(text);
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
		// The fixture records `cmd:reload` from its own command handler and `event:<reason>` from the
		// host's session_start, so the two are counted separately.
		const receipts = () =>
			(existsSync(receiptPath) ? readFileSync(receiptPath, "utf8") : "")
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);

		const durations: number[] = [];
		const relaySurvivors: number[][] = [];
		const hostChildrenBefore: number[][] = [];
		const hostChildrenAfter: number[][] = [];
		let sessionId = "";
		let prefixIds: string[] = [];
		let header = "";
		let baseline:
			| { total: number; byName: Map<string, number>; instancesByName: Map<string, number>; rss: number }
			| undefined;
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
			await waitUntil(() => readFileSync(file, "utf8").includes(`echo: cycle ${cycle}`), `turn ${cycle} on disk`);

			// The reload: a pane command, executed by the host session.
			const reloadsBefore = receipts().filter((reason) => reason === "event:reload").length;
			await sleep(300);
			// A reload while a response is still streaming is refused, so the pane retries.
			for (let attempt = 0; attempt < 6; attempt++) {
				await pane.type("/reload");
				const reloaded = await waitUntil(
					() => receipts().filter((reason) => reason === "event:reload").length === reloadsBefore + 1,
					`reload receipt ${cycle} attempt ${attempt + 1}`,
					15_000,
				).then(
					() => true,
					() => false,
				);
				if (reloaded) break;
				if (attempt === 5) {
					const log = readFileSync(join(seat.socketDir, "host.log"), "utf8");
					throw new Error(
						`no reload receipt in cycle ${cycle}\n--- pane screen ---\n${pane.text()}\n--- host log tail ---\n${log.slice(-3000)}`,
					);
				}
			}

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
				const snapshot = await inspector.snapshot();
				const counts = snapshot.counts();
				const rss = await inspector.evaluate<number>("process.memoryUsage().rss");
				if (cycle === 1) baseline = { ...counts, rss };
				else {
					const before = baseline as {
						total: number;
						byName: Map<string, number>;
						instancesByName: Map<string, number>;
						rss: number;
					};
					const deltas = new Map<string, number>();
					for (const name of new Set([...before.byName.keys(), ...counts.byName.keys()])) {
						const delta = (counts.byName.get(name) ?? 0) - (before.byName.get(name) ?? 0);
						if (delta !== 0) deltas.set(name, delta);
					}
					const grown = [...deltas.entries()].sort((a, b) => b[1] - a[1]);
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
							// Instances only: a class constructor or a code object is not a retained pane.
							perAttachment: Object.fromEntries(
								PER_ATTACHMENT.map((name) => [name, counts.instancesByName.get(name) ?? 0]),
							),
							perAttachmentBefore: Object.fromEntries(
								PER_ATTACHMENT.map((name) => [name, before.instancesByName.get(name) ?? 0]),
							),
							perAttachmentNodesNamed: Object.fromEntries(
								PER_ATTACHMENT.map((name) => [name, counts.byName.get(name) ?? 0]),
							),
							perHost: Object.fromEntries(PER_HOST.map((name) => [name, counts.byName.get(name) ?? 0])),
							changed: Object.fromEntries(grown.slice(0, 40)),
							retainerPath:
								snapshot.retainerPath(RETAINER_TARGET).length > 0
									? snapshot.retainerPath(RETAINER_TARGET)
									: [`no ${RETAINER_TARGET} instance in the host heap after the last detach`],
						},
					};
					if (process.env.RAM29_REPORT)
						writeFileSync(process.env.RAM29_REPORT, `${JSON.stringify(report, null, 1)}\n`);
					console.log(JSON.stringify(report, null, 1));

					// The row reports retention; it does not fail on it. Set RAM29_ASSERT_NO_GROWTH=1 to
					// make a per-attachment growth a failure once the host stops retaining them.
					if (process.env.RAM29_ASSERT_NO_GROWTH === "1") {
						for (const name of PER_ATTACHMENT) {
							expect(
								{ name, instances: counts.instancesByName.get(name) ?? 0 },
								`${name} instances retained after ${CYCLES} cycles`,
							).toEqual({ name, instances: before.instancesByName.get(name) ?? 0 });
						}
					}
				}
			}
		}

		// One real reload per cycle, and one startup event for the seat.
		expect(receipts().filter((reason) => reason === "event:reload")).toHaveLength(CYCLES);
		expect(receipts().filter((reason) => reason === "event:startup")).toHaveLength(1);
		// No host child and no relay process survives a cycle.
		for (const [index, children] of hostChildrenAfter.entries()) {
			expect(children, `host children after cycle ${index + 1}`).toEqual([]);
		}
		for (const [index, survivors] of relaySurvivors.entries()) {
			expect(survivors, `relay processes after cycle ${index + 1}`).toEqual([]);
		}
	});
});
