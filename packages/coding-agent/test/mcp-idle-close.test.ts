import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../src/core/extensions/runner.ts";
import { loadMcpConfig } from "../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { McpToolCache } from "../src/extensions/mcp/tool-cache.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./suite/harness.ts";

const TOOL = "mcp__fixture__echo";
const IDLE_MS = 150;
const FIXTURE = String.raw`
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv[3] && process.argv0 !== process.argv[3]) throw new Error("unexpected spawn command");
appendFileSync(process.argv[2], process.pid + "\n");
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const message = JSON.parse(line);
	if (!("id" in message)) continue;
	let result;
	switch (message.method) {
		case "initialize":
			result = { protocolVersion: "2025-06-18", capabilities: { tools: {} },
				serverInfo: { name: "idle-close-fixture", version: "1.0.0" } };
			break;
		case "tools/list":
			result = { tools: [{ name: "echo", description: "Echo fixture text.", inputSchema: {
				type: "object", properties: { text: { type: "string" } }, required: ["text"],
			} }] };
			break;
		case "tools/call": {
			const text = message.params.arguments.text;
			if (text === "hold") {
				appendFileSync(process.argv[2] + ".started", "started\n");
				const release = process.argv[2] + ".release";
				const deadline = Date.now() + 8000;
				while (!existsSync(release) && Date.now() < deadline) await delay(10);
			}
			if (text === "fail") {
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id,
					error: { code: -32000, message: "fixture failed after receiving the call" } }) + "\n");
				continue;
			}
			result = { content: [{ type: "text", text: "echo: " + text }] };
			break;
		}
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
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		return false;
	}
}

const setups: { dir: string; harness?: Harness }[] = [];

afterEach(async () => {
	for (const { dir, harness } of setups.splice(0)) {
		try {
			if (harness) {
				await emitSessionShutdownEvent(harness.session.extensionRunner, {
					type: "session_shutdown",
					reason: "quit",
				});
			}
		} finally {
			harness?.cleanup();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

async function setup(closeWhenIdle?: boolean, lazy = false, cached = false) {
	const dir = mkdtempSync(join(tmpdir(), "pi-mcp-idle-close-"));
	const cleanup: { dir: string; harness?: Harness } = { dir };
	setups.push(cleanup);
	const fixture = join(dir, "server.mjs");
	const journal = join(dir, "pids");
	writeFileSync(fixture, FIXTURE);
	const configure = (command: string, args: string[], options: { enabled?: boolean; url?: string } = {}) =>
		writeFileSync(
			join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					fixture: {
						command,
						args,
						exposure: cached ? "codemode" : "direct",
						idleTimeout: IDLE_MS / 1000,
						closeWhenIdle,
						lazy,
						...options,
					},
				},
			}),
		);
	const load = () => loadMcpConfig({ agentDir: dir, cwd: dir, projectTrusted: false });
	configure(process.execPath, [fixture, journal]);
	if (cached) {
		const [entry] = load().servers;
		new McpToolCache(dir).set(entry, {
			tools: [
				{
					name: "echo",
					description: "Echo fixture text.",
					inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
				},
			],
			hasResources: false,
		});
	}
	let loads = 0;
	const harness = await createHarness({
		initialActiveToolNames: [],
		extensionFactories: [
			createMcpExtension({
				retainIdleConnections: true,
				loadConfig: () => {
					loads++;
					return load();
				},
				logPath: join(dir, "mcp.log"),
				toolCacheDir: dir,
			}),
		],
	});
	cleanup.harness = harness;
	await harness.session.bindExtensions({});
	const description = () => harness.session.getAllTools().find((tool) => tool.name === TOOL)?.description;
	await vi.waitFor(() => expect(description()).toEqual(expect.stringContaining("Echo fixture text.")), {
		timeout: 5000,
	});
	const pids = () => readFileSync(journal, "utf8").trim().split("\n").map(Number);
	return { harness, description, pids, journal, configure, fixture, dir, load, configLoads: () => loads };
}

function callCachedEcho(harness: Harness, text: string) {
	const runner = harness.session.extensionRunner!;
	const tool = runner.getToolDefinition(TOOL)!;
	return tool.execute(
		"fixture-call",
		{ text },
		undefined,
		undefined,
		runner.createToolContext("fixture-call", undefined),
	);
}

function callEcho(text: string) {
	return fauxAssistantMessage([fauxToolCall(TOOL, { text })], { stopReason: "toolUse" });
}

describe("per-server MCP idle close", () => {
	it("ends the opted-in child, preserves its tool description, and reconnects on the next call", async () => {
		const { harness, description, pids } = await setup(true);
		const [original] = pids();
		const initialDescription = description();
		await vi.waitFor(() => expect(isRunning(original)).toBe(false), { timeout: 3000 });
		expect(description()).toBe(initialDescription);

		harness.setResponses([callEcho("after idle"), fauxAssistantMessage("done")]);
		await harness.session.prompt("Use the existing MCP tool.");
		expect(getMessageText(getToolResult(harness, TOOL))).toBe("echo: after idle");
		expect(pids()).toHaveLength(2);
		expect(description()).toBe(initialDescription);
	});

	it.skipIf(process.platform === "win32")(
		"uses the updated global lazy stdio command and args on the next spawn",
		async () => {
			const { harness, journal, configure, fixture, dir, load, configLoads } = await setup(true, true, true);
			const [original] = load().servers;
			expect(configLoads()).toBe(1);
			expect(existsSync(journal)).toBe(false);
			const updatedCommand = join(dir, "new-node");
			const updatedJournal = join(dir, "new-pids");
			symlinkSync(process.execPath, updatedCommand);
			const updatedFixture = join(dir, "new-server.mjs");
			writeFileSync(updatedFixture, readFileSync(fixture, "utf8").replace('"echo: " + text', '"updated: " + text'));
			configure(updatedCommand, [updatedFixture, updatedJournal, updatedCommand]);
			expect((await callCachedEcho(harness, "next spawn")).content).toEqual([
				{ type: "text", text: "updated: next spawn" },
			]);
			expect(existsSync(updatedJournal)).toBe(true);
			expect(existsSync(journal)).toBe(false);
			const cache = new McpToolCache(dir);
			expect(cache.get(original)).toBeUndefined();
			expect(cache.get(load().servers[0])?.tools.map((tool) => tool.name)).toEqual(["echo"]);

			const child = Number(readFileSync(updatedJournal, "utf8").trim());
			await vi.waitFor(() => expect(isRunning(child)).toBe(false), { timeout: 3000 });
			configure(process.execPath, [fixture, journal]);
			expect((await callCachedEcho(harness, "after idle")).content).toEqual([
				{ type: "text", text: "echo: after idle" },
			]);
			expect(existsSync(journal)).toBe(true);
		},
	);

	it("does not fall back to the captured command if the global server was disabled", async () => {
		const { harness, configure, fixture, journal } = await setup(true, true, true);
		configure(process.execPath, [fixture, journal], { enabled: false });
		await expect(callCachedEcho(harness, "must not spawn")).rejects.toThrow(
			"no longer has the same enabled global lazy stdio entry",
		);
		expect(existsSync(journal)).toBe(false);
	});

	it("refuses stdio to HTTP drift even if the fresh definition retains a command", async () => {
		const { harness, configure, fixture, journal, load } = await setup(true, true, true);
		configure(process.execPath, [fixture, journal], { url: "https://fixture.invalid" });
		const fresh = load();
		expect(fresh.errors).toEqual([]);
		expect(fresh.servers[0].config).toMatchObject({ command: process.execPath, url: "https://fixture.invalid" });
		await expect(callCachedEcho(harness, "must not spawn")).rejects.toThrow(
			"no longer has the same enabled global lazy stdio entry",
		);
		expect(existsSync(journal)).toBe(false);
	});

	it("does not refresh an eager direct entry even with lazy set", async () => {
		const { harness, pids, configure, fixture, journal, configLoads } = await setup(true, true);
		expect(configLoads()).toBe(1);
		const [original] = pids();
		await vi.waitFor(() => expect(isRunning(original)).toBe(false), { timeout: 3000 });
		configure(join(journal, "must-not-execute"), [fixture, journal]);
		harness.setResponses([callEcho("captured"), fauxAssistantMessage("done")]);
		await harness.session.prompt("Use the direct MCP tool.");
		expect(getMessageText(getToolResult(harness, TOOL))).toBe("echo: captured");
		expect(configLoads()).toBe(1);
		expect(pids()).toHaveLength(2);
	});

	it("keeps the child during an in-flight stdio request", async () => {
		const { harness, pids, journal } = await setup(true);
		const [original] = pids();
		harness.setResponses([callEcho("hold"), fauxAssistantMessage("done")]);
		const running = harness.session.prompt("Call the slow fixture.");
		try {
			await vi.waitFor(() => expect(existsSync(`${journal}.started`)).toBe(true));
			await delay(IDLE_MS * 3);
			expect(isRunning(original)).toBe(true);
		} finally {
			writeFileSync(`${journal}.release`, "release");
			await running;
		}
		expect(getMessageText(getToolResult(harness, TOOL))).toBe("echo: hold");
		await vi.waitFor(() => expect(isRunning(original)).toBe(false), { timeout: 3000 });
	});

	it("keeps the child between calls in the same agent task", async () => {
		const { harness, pids } = await setup(true);
		const [original] = pids();
		const betweenCalls = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		harness.setResponses([
			callEcho("first"),
			async () => {
				betweenCalls.resolve();
				await resume.promise;
				return callEcho("second");
			},
			fauxAssistantMessage("done"),
		]);
		const running = harness.session.prompt("Use the same MCP server twice.");
		try {
			await betweenCalls.promise;
			await delay(IDLE_MS * 3);
			expect(isRunning(original)).toBe(true);
		} finally {
			resume.resolve();
			await running;
		}
		expect(pids()).toEqual([original]);
		await vi.waitFor(() => expect(isRunning(original)).toBe(false), { timeout: 3000 });
	});

	it("retains a transport after an operation whose outcome is uncertain", async () => {
		const { harness, pids } = await setup(true);
		const [original] = pids();
		harness.setResponses([callEcho("fail"), fauxAssistantMessage("done")]);
		await harness.session.prompt("Call the fixture once.");
		expect(getToolResult(harness, TOOL).isError).toBe(true);
		await delay(IDLE_MS * 3);
		expect(isRunning(original)).toBe(true);
		expect(pids()).toEqual([original]);
	});

	it.each([undefined, false])("retains the live child when the opt-in is %s", async (optIn) => {
		const { pids } = await setup(optIn);
		await delay(IDLE_MS * 3);
		expect(pids()).toHaveLength(1);
		expect(isRunning(pids()[0])).toBe(true);
	});

	it("keeps a hosted session loaded while a server is connected, and lets it go after the idle close", async () => {
		const objection = (harness: Harness) => harness.session.extensionRunner.findUnloadObjection();
		const retained = await setup();
		expect(await objection(retained.harness)).toMatch(/MCP server "fixture" is connected/);

		const { harness, pids } = await setup(true);
		await vi.waitFor(() => expect(isRunning(pids()[0])).toBe(false), { timeout: 3000 });
		await vi.waitFor(async () => expect(await objection(harness)).toBeUndefined(), { timeout: 3000 });
		harness.setResponses([callEcho("again"), fauxAssistantMessage("done")]);
		await harness.session.prompt("Use the existing MCP tool.");
		expect(await objection(harness)).toMatch(/MCP server "fixture" is connected/);
	});
});
