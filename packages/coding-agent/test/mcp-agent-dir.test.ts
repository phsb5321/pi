import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";

/** Minimal ExtensionAPI for session_start with invalid server configs (no connection is started). */
function fakeApi(handlers: Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>): ExtensionAPI {
	return {
		on: (event: string, handler: (event: never, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		getMcpServers: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		registerTool: () => {},
		registerCommand: () => {},
		registerToolRenderer: () => {},
		registerMcpServer: () => {},
		registerPendingNamespace: () => {},
		getPendingNamespaces: () => [],
		setActiveTools: () => {},
	} as unknown as ExtensionAPI;
}

describe("MCP extension agentDir binding", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.reverse()) cleanup();
		cleanups.length = 0;
	});

	it("reads mcp.json from the configured agentDir rather than the host process's agent directory", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "mcp-agent-dir-test-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		const cwd = join(agentDir, "cwd");
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { broken_seat_marker: {} } }));

		const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>();
		const factory = createMcpExtension({ agentDir });
		factory(fakeApi(handlers));

		const notify = vi.fn();
		const ctx = {
			cwd,
			env: {},
			isProjectTrusted: () => false,
			ui: { notify },
			isIdle: () => true,
			hasPendingMessages: () => false,
		} as unknown as ExtensionContext;

		const starts = handlers.get("session_start") ?? [];
		expect(starts.length).toBeGreaterThan(0);
		for (const start of starts) await start({ type: "session_start", reason: "startup" } as never, ctx);

		const messages = notify.mock.calls.map((call) => String(call[0])).join("\n");
		expect(messages).toContain("broken_seat_marker");
	});
});
