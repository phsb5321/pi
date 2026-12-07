import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { McpOAuthCredentialStore, McpServerConnection } from "../src/extensions/mcp/runtime.ts";
import { fakeMcpServer, MCP_FIXTURE_IDLE_MS } from "./fixtures/mcp-in-memory-server.ts";

/** PORT-HARDEN F13: a hold on the opted-in idle close must re-arm, not switch the close off. */
describe("MCP idle close holds", () => {
	const connections: McpServerConnection[] = [];

	afterEach(async () => {
		for (const connection of connections.splice(0)) await connection.close();
	});

	function connect(
		createTransport: () => ReturnType<typeof fakeMcpServer>,
		isSessionSettled: () => boolean | undefined,
	) {
		const entry: McpServerEntry = {
			name: "fixture",
			config: { command: "unused", idleTimeout: MCP_FIXTURE_IDLE_MS / 1000 },
			source: "test",
			closeWhenIdle: true,
		};
		const connection = new McpServerConnection({
			entry,
			cwd: process.cwd(),
			lifecycleOwner: {},
			isSessionSettled,
			createTransport: () => createTransport().transport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			onTools: () => {},
		});
		connections.push(connection);
		return connection;
	}

	it("closes an idle server once a hold that clears by itself is checked again", async () => {
		let settled: boolean | undefined;
		let opened = 0;
		const server = fakeMcpServer();
		const closes = vi.spyOn(server.peer, "close");
		const connection = connect(
			() => {
				opened++;
				return server;
			},
			() => settled,
		);
		await connection.callTool("echo", {}, {});
		expect(connection.state).toBe("connected");
		// Several idle timeouts pass while the session state is unavailable: held, and still armed.
		await delay(MCP_FIXTURE_IDLE_MS * 6);
		expect(connection.state).toBe("connected");
		expect(closes).not.toHaveBeenCalled();
		settled = true;
		await vi.waitFor(() => expect(connection.state).toBe("idle"), { timeout: 3000 });
		expect(closes).toHaveBeenCalledTimes(1);
		expect(opened).toBe(1);
	});
});
