import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../src/core/extensions/runner.ts";
import { validateRegisteredMcpServerConfig } from "../src/core/mcp-servers.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { McpToolCache, startKey } from "../src/extensions/mcp/tool-cache.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const TOOL = "mcp__regfix__echo";
const IDLE_SECONDS = 0.5;

const FIXTURE = String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.argv[2], process.pid + "\n");
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const message = JSON.parse(line);
	if (!("id" in message)) continue;
	let result;
	switch (message.method) {
		case "initialize":
			result = { protocolVersion: "2025-06-18", capabilities: { tools: {} },
				serverInfo: { name: "regfix", version: "1.0.0" } };
			break;
		case "tools/list":
			result = { tools: [{ name: "echo", description: "Registered echo tool.", inputSchema: {
				type: "object", properties: { text: { type: "string" } }, required: ["text"],
			} }] };
			break;
		case "tools/call":
			result = { content: [{ type: "text", text: "echo: " + message.params.arguments.text }] };
			break;
		default:
			result = {};
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
}
`;

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const cleanups: { dir: string; harness?: Harness }[] = [];

afterEach(async () => {
	for (const entry of cleanups.splice(0)) {
		try {
			if (entry.harness) {
				await emitSessionShutdownEvent(entry.harness.session.extensionRunner, {
					type: "session_shutdown",
					reason: "quit",
				});
			}
		} finally {
			entry.harness?.cleanup();
			rmSync(entry.dir, { recursive: true, force: true });
		}
	}
}, 30_000);

async function setup(options: { lazy?: boolean; closeWhenIdle?: unknown; cached?: boolean }) {
	const dir = mkdtempSync(join(tmpdir(), "pi-mcp-reg-idle-"));
	const cleanup: { dir: string; harness?: Harness } = { dir };
	cleanups.push(cleanup);
	const fixture = join(dir, "server.mjs");
	const journal = join(dir, "pids");
	writeFileSync(fixture, FIXTURE);
	const buildConfig = () => ({
		command: process.execPath,
		args: [fixture, journal],
		exposure: "codemode" as const,
		lazy: options.lazy ?? true,
		idleTimeout: IDLE_SECONDS,
		...(options.closeWhenIdle !== undefined ? { closeWhenIdle: options.closeWhenIdle } : {}),
		description: "Registered fixture server.",
	});
	const config = buildConfig();
	if (options.cached) {
		new McpToolCache(dir).set(
			{ name: "regfix", config, source: "ext.ts", scope: "extension" },
			{
				tools: [
					{
						name: "echo",
						description: "Registered echo tool.",
						inputSchema: {
							type: "object",
							properties: { text: { type: "string" } },
							required: ["text"],
						},
					},
				],
				hasResources: false,
			},
		);
	}
	const harness = await createHarness({
		initialActiveToolNames: [],
		extensionFactories: [
			createMcpExtension({
				retainIdleConnections: true,
				logPath: join(dir, "mcp.log"),
				toolCacheDir: dir,
			}),
			(pi) => {
				pi.registerMcpServer("regfix", config as Parameters<typeof pi.registerMcpServer>[1]);
			},
		],
	});
	cleanup.harness = harness;
	await harness.session.bindExtensions({});
	const runner = () => harness.session.extensionRunner!;
	const description = () => runner().getToolDefinition(TOOL)?.description;
	const callEcho = (text: string) =>
		runner()
			.getToolDefinition(TOOL)!
			.execute("call-1", { text }, undefined, undefined, runner().createToolContext("call-1", undefined));
	const pids = () =>
		existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];
	return { harness, pids, description, callEcho };
}

describe("extension-registered MCP closeWhenIdle", () => {
	it("lazy+cached+closeWhenIdle starts on first call, closes when idle, and reconnects on next call", async () => {
		const { pids, description, callEcho } = await setup({
			lazy: true,
			closeWhenIdle: true,
			cached: true,
		});
		// Seeded from tool cache: child never spawned at session start.
		await vi.waitFor(() => expect(description()).toContain("Registered echo tool."), { timeout: 20_000 });
		expect(pids()).toHaveLength(0);

		const first = await callEcho("one");
		expect(first.content).toEqual([{ type: "text", text: "echo: one" }]);
		expect(pids()).toHaveLength(1);
		const [firstPid] = pids();
		expect(isRunning(firstPid!)).toBe(true);

		// Idle close fires once the session is settled.
		await vi.waitFor(() => expect(isRunning(firstPid!)).toBe(false), { timeout: 20_000 });
		expect(description()).toContain("Registered echo tool.");

		// Next call reconnects in the same live session and serves the tool.
		const second = await callEcho("two");
		expect(second.content).toEqual([{ type: "text", text: "echo: two" }]);
		expect(pids()).toHaveLength(2);
		expect(pids()[1]).not.toBe(firstPid);
	}, 45_000);

	it("lazy+closeWhenIdle without cache connects once at startup then closes and reconnects", async () => {
		const { pids, callEcho } = await setup({ lazy: true, closeWhenIdle: true, cached: false });
		await vi.waitFor(() => expect(pids()).toHaveLength(1), { timeout: 20_000 });
		const [firstPid] = pids();
		await vi.waitFor(() => expect(isRunning(firstPid!)).toBe(false), { timeout: 20_000 });

		const result = await callEcho("after");
		expect(result.content).toEqual([{ type: "text", text: "echo: after" }]);
		expect(pids()).toHaveLength(2);
	}, 45_000);

	it("retains the live child when closeWhenIdle is absent on extension registration", async () => {
		const { pids } = await setup({ lazy: true, closeWhenIdle: undefined, cached: false });
		await vi.waitFor(() => expect(pids()).toHaveLength(1), { timeout: 20_000 });
		await delay(IDLE_SECONDS * 1000 * 3);
		expect(pids()).toHaveLength(1);
		expect(isRunning(pids()[0]!)).toBe(true);
	}, 45_000);

	it("rejects a non-boolean closeWhenIdle and keeps cache startKey stable", () => {
		for (const bad of ["yes", 1, null]) {
			expect(validateRegisteredMcpServerConfig("bad", { command: "/bin/true", closeWhenIdle: bad })).toContain(
				"closeWhenIdle must be a boolean",
			);
		}
		const ok = validateRegisteredMcpServerConfig("ok", { command: "/bin/true", closeWhenIdle: true, lazy: true });
		expect(ok).toEqual({ config: { command: "/bin/true", lazy: true }, closeWhenIdle: true });

		const base = { command: "/bin/true", lazy: true };
		const a = startKey({ name: "x", config: base, source: "e.ts", scope: "extension" });
		const b = startKey({ name: "x", config: base, closeWhenIdle: true, source: "e.ts", scope: "extension" });
		expect(a).toBe(b);
	});
});
