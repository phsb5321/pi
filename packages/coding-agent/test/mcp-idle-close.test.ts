import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../src/core/extensions/runner.ts";
import { loadMcpConfig } from "../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./suite/harness.ts";

const TOOL = "mcp__fixture__echo";
const IDLE_MS = 150;
const FIXTURE = String.raw`
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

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

async function setup(closeWhenIdle?: boolean) {
	const dir = mkdtempSync(join(tmpdir(), "pi-mcp-idle-close-"));
	const cleanup: { dir: string; harness?: Harness } = { dir };
	setups.push(cleanup);
	const fixture = join(dir, "server.mjs");
	const journal = join(dir, "pids");
	writeFileSync(fixture, FIXTURE);
	writeFileSync(
		join(dir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				fixture: {
					command: process.execPath,
					args: [fixture, journal],
					exposure: "direct",
					idleTimeout: IDLE_MS / 1000,
					closeWhenIdle,
				},
			},
		}),
	);
	const harness = await createHarness({
		initialActiveToolNames: [],
		extensionFactories: [
			createMcpExtension({
				retainIdleConnections: true,
				loadConfig: () => loadMcpConfig({ agentDir: dir, cwd: dir, projectTrusted: false }),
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
	return { harness, description, pids, journal };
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
});
