/**
 * RS4 item 2: a shared host gives every seat its own scratch root (TMPDIR, PI_SCRATCH_DIR, PI_ARTIFACT_ROOT in the seat's
 * env and in the env of every tool it spawns) and never writes its own process.env. Real SharedSessionHost, real bash
 * tool with the host's spawn hook, faux provider; no network.
 *
 * Claim: distinct roots and scoped cleanup. Not a security boundary: mode 0700 does not separate two seats of one OS user.
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { type SharedClientContext, SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

/** The parsed lines of the scratch ledger of a host. */
const ledgerLines = (parent: string) =>
	readFileSync(path.join(parent, "ledger.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { state: string; root: string });

const KEYS = ["TMPDIR", "PI_SCRATCH_DIR", "PI_ARTIFACT_ROOT"] as const;
const grants = {
	a: { clientId: "a", secret: "rs4-secret-a" },
	b: { clientId: "b", secret: "rs4-secret-b" },
};

describe("shared host: per-seat scratch roots", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function setup(options: { scratch: boolean; paneEnv?: Record<string, string> }) {
		const root = mkdtempSync(path.join(tmpdir(), "rs4-seat-scratch-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const parent = path.join(root, "host-owned", "scratch");
		mkdirSync(path.join(root, "host-owned"), { mode: 0o700 });
		const leftLog: string[] = [];
		const host = new SharedSessionHost(
			options.scratch
				? {
						seatScratchParent: parent,
						onScratchLeft: (id, root, note) => leftLog.push(`${id} ${root}${note ? ` ${note}` : ""}`),
					}
				: {},
		);
		const harnesses = new Map<string, Harness>();
		const contexts = new Map<string, SharedClientContext>();
		const openSeat = async (id: keyof typeof grants) => {
			const seatCwd = path.join(root, id);
			mkdirSync(seatCwd);
			const registration = {
				...grants[id],
				cwd: seatCwd,
				env: { PI_TEST_CLIENT: id, ...options.paneEnv },
				open: async (context: SharedClientContext) => {
					contexts.set(id, context);
					const harness = await createHarness({
						cwd: context.cwd,
						tools: [createBashTool(context.cwd, { spawnHook: context.spawnHook })],
						sessionManager: SessionManager.create(context.cwd, path.join(root, `sessions-${id}`)),
					});
					harnesses.set(id, harness);
					cleanups.push(() => harness.cleanup());
					return harness.session;
				},
			};
			await host.register(registration);
		};
		await openSeat("a");
		await openSeat("b");
		return { root, parent, host, harnesses, contexts, leftLog };
	}

	const probe = (who: string) =>
		`printf '%s' ${who} > "$TMPDIR/who.txt"; printf '%s|%s|%s' "$TMPDIR" "$PI_SCRATCH_DIR" "$PI_ARTIFACT_ROOT"`;

	async function runProbes(host: SharedSessionHost, harnesses: Map<string, Harness>) {
		for (const id of ["a", "b"]) {
			harnesses.get(id)!.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: probe(id.toUpperCase()) }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
		}
		const panes = [host.attach(grants.a), host.attach(grants.b)];
		await Promise.all([panes[0].prompt("probe A"), panes[1].prompt("probe B")]);
		for (const pane of panes) pane.detach();
		const seen = (id: string) =>
			getMessageText(getToolResult(harnesses.get(id)!, "bash"))
				.trim()
				.split("|");
		return { a: seen("a"), b: seen("b") };
	}

	it("puts a distinct private root into each seat's ctx env and each seat's real tool spawn env", async () => {
		const before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
		const { host, harnesses, contexts, parent } = await setup({
			scratch: true,
			paneEnv: { TMPDIR: "/pane/machine/tmp" },
		});
		const { a, b } = await runProbes(host, harnesses);

		// each seat's tool saw its own root under all three names, and the pane's own TMPDIR did not survive
		expect(new Set(a).size).toBe(1);
		expect(new Set(b).size).toBe(1);
		expect(a[0]).not.toBe(b[0]);
		expect(a[0].startsWith(`${parent}/seat-a-`)).toBe(true);
		expect(b[0].startsWith(`${parent}/seat-b-`)).toBe(true);
		// the same root is what the extension context sees (ctx.env is context.env)
		for (const [id, seen] of [
			["a", a],
			["b", b],
		] as const) {
			expect(KEYS.map((key) => contexts.get(id)!.env[key])).toEqual([seen[0], seen[0], seen[0]]);
		}
		// each tool's file landed in its own root only
		expect(readFileSync(path.join(a[0], "who.txt"), "utf8")).toBe("A");
		expect(readFileSync(path.join(b[0], "who.txt"), "utf8")).toBe("B");
		expect(readdirSync(a[0]).sort()).toEqual([".pi-seat-owner.json", "who.txt"]); // the tool's file and the host's owner record
		// roots are real directories, mode 0700
		for (const root of [a[0], b[0]]) expect(statSync(root).mode & 0o777).toBe(0o700);
		// the host's own env was never written (no artifact roots created in the host env)
		for (const key of KEYS) expect(process.env[key]).toBe(before[key]);
		expect(readdirSync(parent).filter((name) => name.startsWith("seat-")).length).toBe(2); // plus the ledger
	});

	it("a refused seat's root is left and recorded, the other seats' files stay, and closing the host removes nothing", async () => {
		const { host, harnesses, parent } = await setup({ scratch: true });
		const { a, b } = await runProbes(host, harnesses);

		// a third registration is refused after its root was created: its root is left and recorded like any other, A and B are untouched
		await expect(
			host.register({
				clientId: "c",
				secret: "synthetic-grant-c",
				cwd: tmpdir(),
				env: {},
				async open() {
					throw new Error("open refused");
				},
			}),
		).rejects.toThrow("open refused");
		const roots = readdirSync(parent).filter((name) => name.startsWith("seat-"));
		expect(roots.length).toBe(3);
		expect(roots).toEqual(expect.arrayContaining([a[0], b[0]].map((p) => p.slice(parent.length + 1))));
		expect(readFileSync(path.join(a[0], "who.txt"), "utf8")).toBe("A");
		expect(readFileSync(path.join(b[0], "who.txt"), "utf8")).toBe("B");

		// RS7-A: closing the host removes NOTHING. Every root is left for an outside reaper, each is recorded, and the refused seat's root too.
		await host.close();
		expect(existsSync(a[0])).toBe(true);
		expect(existsSync(b[0])).toBe(true);
		expect(readFileSync(path.join(a[0], "who.txt"), "utf8")).toBe("A");
		const states = ledgerLines(parent);
		const count = (root: string, state: string) => states.filter((l) => l.root === root && l.state === state).length;
		expect([
			count(a[0], "created"),
			count(a[0], "released"),
			count(b[0], "created"),
			count(b[0], "released"),
		]).toEqual([1, 1, 1, 1]);
		expect(states.filter((l) => l.state === "released").length).toBe(3); // a, b and the refused third seat
	});

	it("unregister(a) records the release of seat a only and removes nothing, even a root nothing holds", async () => {
		const { host, harnesses, parent, leftLog } = await setup({ scratch: true });
		const { a, b } = await runProbes(host, harnesses);
		await host.unregister("a");
		expect(leftLog).toEqual([`a ${a[0]}`]); // reported once, with no failure note
		expect(existsSync(a[0])).toBe(true); // left: the host never removes a root
		expect(existsSync(path.join(a[0], "who.txt"))).toBe(true);
		expect(existsSync(path.join(b[0], "who.txt"))).toBe(true); // seat B untouched
		const released = ledgerLines(parent).filter((l) => l.state === "released");
		expect(released.map((l) => l.root)).toEqual([a[0]]);
		await expect(host.unregister("a")).rejects.toThrow("not registered");
		await host.close();
		expect(existsSync(a[0])).toBe(true);
		expect(existsSync(b[0])).toBe(true);
	});

	it("no host source file can remove a directory tree: the removal was deleted, not bounded (RS7-A)", () => {
		for (const file of ["../../src/core/seat-scratch.ts", "../../src/core/shared-session-host.ts"]) {
			const text = readFileSync(new URL(file, import.meta.url), "utf8");
			expect(text).not.toMatch(/\brmSync\b|\brm\(|recursive:\s*true|findScratchHolder|readlinkSync/);
		}
	});

	// RS6-A item 2: RELEASING is set before any await.
	it("a seat that is being released cannot be attached, and concurrent unregister/close release it once", async () => {
		const { host, harnesses, parent } = await setup({ scratch: true });
		const { a, b } = await runProbes(host, harnesses);
		const dispose = vi.spyOn(harnesses.get("a")!.session, "dispose");

		const first = host.unregister("a");
		// the release has started, nothing has been awaited yet: attach with the right secret is refused with a clear error
		expect(() => host.attach(grants.a)).toThrow("being released");
		const second = host.unregister("a"); // same release, same outcome
		const closing = host.close(); // and a close that finds the seat already releasing
		await Promise.all([first, second, closing]);

		expect(dispose).toHaveBeenCalledTimes(1);
		expect(existsSync(a[0])).toBe(true); // left in place
		expect(existsSync(b[0])).toBe(true); // the close released the other seat and left its root too
		const released = ledgerLines(parent).filter((l) => l.state === "released");
		expect(released.map((l) => l.root).sort()).toEqual([a[0], b[0]].sort()); // one release line per seat: the shared promise released once
		await expect(host.unregister("a")).rejects.toThrow("not registered");
	});

	const failingSeat = (host: SharedSessionHost, clientId: string) =>
		host.register({
			clientId,
			secret: `synthetic-${clientId}`,
			cwd: tmpdir(),
			env: {},
			open: async () => Promise.reject(new Error("open refused")),
		});

	it("opens another seat beyond 512 retained roots without replacing retained output", async () => {
		const { host, parent } = await setup({ scratch: true });
		for (let n = 0; n < 512; n++) mkdirSync(path.join(parent, `seat-retained-${n}`));
		const kept = path.join(parent, "seat-retained-0", "out");
		writeFileSync(kept, "retained");
		await expect(failingSeat(host, "c")).rejects.toThrow("open refused");
		expect(readdirSync(parent).filter((name) => name.startsWith("seat-"))).toHaveLength(515);
		expect(readFileSync(kept, "utf8")).toBe("retained");
		expect(
			ledgerLines(parent)
				.filter((row) => row.root.startsWith(`${parent}/seat-c-`))
				.map((row) => row.state),
		).toEqual(["created", "released"]);
	});

	it("reaches the open callback after 16 prior registrations of the same id and retains each root", async () => {
		const { host, parent } = await setup({ scratch: true });
		for (let n = 0; n < 17; n++) await expect(failingSeat(host, "c")).rejects.toThrow("open refused");
		const retained = readdirSync(parent).filter((name) => name.startsWith("seat-c-"));
		expect(retained).toHaveLength(17);
		const history = ledgerLines(parent).filter((row) => row.root.startsWith(`${parent}/seat-c-`));
		for (const root of retained)
			expect(history.filter((row) => row.root === path.join(parent, root)).map((row) => row.state)).toEqual([
				"created",
				"released",
			]);
	});

	it("without the option the host keeps the pane's env as before (control)", async () => {
		const paneTmp = mkdtempSync(path.join(tmpdir(), "rs4-pane-tmp-"));
		cleanups.push(() => rmSync(paneTmp, { recursive: true, force: true }));
		const { host, harnesses } = await setup({ scratch: false, paneEnv: { TMPDIR: paneTmp } });
		const { a, b } = await runProbes(host, harnesses);
		// both seats write into the one directory the panes named: the shared-TMPDIR behaviour the option replaces
		expect(a[0]).toBe(paneTmp);
		expect(b[0]).toBe(paneTmp);
	});
});
