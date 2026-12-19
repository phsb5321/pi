/**
 * The grant lifecycle of a pane that goes away while its attach is still pending.
 *
 * A consumed grant gets exactly one terminal notification. The pending-attach branch (F11) used to detach
 * the host attachment it had just acquired and return without telling the grant's owner, so the seat claim
 * stayed set and every later open was refused for good.
 *
 * This suite drives the real `SharedSocketServer` and the real `PilotOpener` over a real Unix socket, with
 * a bounded fixture host and a stubbed presentation: no provider, no session factory, no credential. The
 * fixture seeds F11 prior-relay occupancy explicitly and controls its timer, which is the interleaving the
 * branch needs; it does not claim that interleaving is reachable in production.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { PilotOpener } from "../../src/modes/shared-host/pilot-opener.ts";
import { SharedSocketServer } from "../../src/modes/shared-host/socket-server.ts";

// The presentation is stubbed for this suite. vi.mock is hoisted above the imports, so the real socket
// server and the real opener below see the stub.
vi.mock("../../src/modes/shared-host/presentation.ts", () => ({
	RemoteTerminal: class {
		columns: number;
		rows: number;
		constructor(_write: unknown, columns: number, rows: number) {
			this.columns = columns;
			this.rows = rows;
		}
		input(): void {}
		resize(columns: number, rows: number): void {
			this.columns = columns;
			this.rows = rows;
		}
	},
	presentSharedSession: () => ({ stop: () => {}, redraw: () => {} }),
}));

/** The server's constructor is private, so its instance type comes from the public `listen`. */
type SocketServer = Awaited<ReturnType<typeof SharedSocketServer.listen>>;
type Opener = InstanceType<typeof PilotOpener>;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Mode = "normal" | "refused" | "expiry";

interface Rig {
	readonly opener: Opener;
	readonly server: SocketServer;
	readonly request: { sessionFile: string; cwd: string; env: Record<string, string> };
	readonly callbacks: string[];
	readonly attempts: () => number;
	readonly detached: () => number;
	readonly attached: () => boolean;
	readonly socketPath: string;
	readonly root: string;
	/** Lets the fixture host accept an attach: F11's retry only succeeds once the prior relay is gone. */
	readonly setReady: (value: boolean) => void;
}

/** One seat, one fixture host, one real socket server, and the callbacks its owner records. */
async function rig(mode: Mode | "abandoned-await"): Promise<Rig> {
	const runtime = process.env.XDG_RUNTIME_DIR ?? tmpdir();
	const root = mkdtempSync(join(runtime, "gl-"));
	const dir = join(root, "seat");
	const grants = join(root, "grants");
	mkdirSync(dir, { recursive: true });
	mkdirSync(grants, { mode: 0o700 }); // listen no longer chmods a grants directory it did not create
	const socketPath = join(root, "h.sock");
	let attached = false;
	let ready = mode !== "abandoned-await";
	let attempts = 0;
	let detached = 0;
	const callbacks: string[] = [];
	const host = {
		register: async () => "fixture-session",
		isAttached: () => attached,
		attach: () => {
			attempts++;
			if (mode === "refused" || !ready) throw new Error("already attached");
			attached = true;
			return {
				detach: () => {
					attached = false;
					detached++;
				},
			};
		},
	} as unknown as SharedSessionHost;
	const opener = new PilotOpener(
		{
			sessionsDir: dir,
			plan: async () => ({
				cwd: dir,
				assertReattach: () => {},
				create: async () => Promise.reject(new Error("the session factory must not run")),
			}),
		},
		host,
	);
	const request = { sessionFile: join(dir, "seat.jsonl"), cwd: dir, env: {} };
	const server = await SharedSocketServer.listen({
		host,
		socketPath,
		grantDir: grants,
		grantTtlMs: 30,
		onAttach: (clientId: string, outcome: string) => {
			callbacks.push(outcome);
			opener.release(clientId);
		},
		onGrantExpired: (clientId: string) => {
			callbacks.push("expired");
			opener.release(clientId);
		},
	});
	return {
		opener,
		server,
		request,
		callbacks,
		attempts: () => attempts,
		detached: () => detached,
		attached: () => attached,
		socketPath,
		root,
		setReady: (value: boolean) => {
			ready = value;
		},
	};
}

/** Sends the hello line of `grantFile` on a real socket and returns it. */
function pane(socketPath: string, grantFile: string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath, () => {
			socket.write(`${readFileSync(grantFile, "utf8")} 80 24\n`);
			resolve(socket);
		});
		socket.on("error", reject);
	});
}

async function reopen(r: Rig): Promise<string | null> {
	try {
		await r.opener.open(r.request);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

describe("shared pilot grant lifecycle: a consumed grant gets exactly one terminal notification", () => {
	const roots: string[] = [];
	afterEach(() => {
		while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
	});

	it("notifies once and frees the seat when the pane goes away during a pending attach", async () => {
		const r = await rig("abandoned-await");
		roots.push(r.root);
		const credentials = await r.opener.open(r.request);
		const grantFile = r.server.issueGrant(credentials);
		const socket = await pane(r.socketPath, grantFile);
		// F11: the previous relay of this client is still detaching, so the attach is retried.
		(r.server as unknown as { terminals: Map<string, unknown> }).terminals.set(credentials.clientId, {
			fixture: "prior-closing-relay",
		});
		await delay(20);
		// The pane leaves before the retried attach resolves, then the prior relay is gone.
		socket.destroy();
		await delay(5);
		r.setReady(true);
		await delay(60);

		expect(r.attempts()).toBeGreaterThan(0);
		expect(r.detached()).toBe(1);
		expect(r.attached()).toBe(false);
		// Exactly one terminal notification for the consumed grant.
		expect(r.callbacks).toEqual(["refused"]);
		// The seat reopens: the claim was released, and only once.
		expect(await reopen(r)).toBeNull();
		expect(r.callbacks).toEqual(["refused"]);
		await r.server.close();
		r.opener.close();
	});

	it("keeps the normal attach control: one notification and a seat that reopens", async () => {
		const r = await rig("normal");
		roots.push(r.root);
		const credentials = await r.opener.open(r.request);
		const socket = await pane(r.socketPath, r.server.issueGrant(credentials));
		await delay(30);
		socket.destroy();
		await delay(30);
		expect(r.callbacks).toEqual(["attached"]);
		expect(r.detached()).toBe(1);
		expect(await reopen(r)).toBeNull();
		await r.server.close();
		r.opener.close();
	});

	it("keeps the refused attach control: one notification and a seat that reopens", async () => {
		const r = await rig("refused");
		roots.push(r.root);
		const credentials = await r.opener.open(r.request);
		const socket = await pane(r.socketPath, r.server.issueGrant(credentials));
		await delay(60);
		expect(r.callbacks).toEqual(["refused"]);
		expect(r.detached()).toBe(0);
		expect(await reopen(r)).toBeNull();
		socket.destroy();
		await r.server.close();
		r.opener.close();
	});

	it("keeps the unused grant expiry control: one notification and a seat that reopens", async () => {
		const r = await rig("expiry");
		roots.push(r.root);
		const credentials = await r.opener.open(r.request);
		r.server.issueGrant(credentials);
		await delay(90);
		expect(r.callbacks).toEqual(["expired"]);
		expect(await reopen(r)).toBeNull();
		await r.server.close();
		r.opener.close();
	});
});
