/**
 * RS4 item 2: a shared host gives every seat its own scratch root (TMPDIR, PI_SCRATCH_DIR, PI_ARTIFACT_ROOT in the seat's
 * env and in the env of every tool it spawns) and never writes its own process.env. Real SharedSessionHost, real bash
 * tool with the host's spawn hook, faux provider; no network.
 *
 * Claim: distinct roots and scoped cleanup. Not a security boundary: mode 0700 does not separate two seats of one OS user.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { type SharedClientContext, SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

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
		const host = new SharedSessionHost(options.scratch ? { seatScratchParent: parent } : {});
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
		return { root, parent, host, harnesses, contexts };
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
		await Promise.all([host.attach(grants.a).prompt("probe A"), host.attach(grants.b).prompt("probe B")]);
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
		expect(readdirSync(a[0])).toEqual(["who.txt"]);
		// roots are real directories, mode 0700
		for (const root of [a[0], b[0]]) expect(statSync(root).mode & 0o777).toBe(0o700);
		// the host's own env was never written (no artifact roots created in the host env)
		for (const key of KEYS) expect(process.env[key]).toBe(before[key]);
		expect(readdirSync(parent).length).toBe(2);
	});

	it("removes only a released seat's root: a refused seat leaves the other seat's files, closing the host removes the rest", async () => {
		const { host, harnesses, parent } = await setup({ scratch: true });
		const { a, b } = await runProbes(host, harnesses);

		// a third registration is refused after its root was created: only its own root goes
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
		expect(readdirSync(parent).sort()).toEqual([a[0], b[0]].map((p) => p.slice(parent.length + 1)).sort());
		expect(readFileSync(path.join(a[0], "who.txt"), "utf8")).toBe("A");
		expect(readFileSync(path.join(b[0], "who.txt"), "utf8")).toBe("B");

		await host.close();
		expect(existsSync(a[0])).toBe(false);
		expect(existsSync(b[0])).toBe(false);
		expect(existsSync(parent)).toBe(true);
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
