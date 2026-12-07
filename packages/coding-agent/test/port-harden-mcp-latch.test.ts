import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { McpOAuthCredentialStore, McpServerConnection } from "../src/extensions/mcp/runtime.ts";
import { fakeMcpServer, MCP_FIXTURE_IDLE_MS } from "./fixtures/mcp-in-memory-server.ts";

/** PORT-HARDEN F12: a refused idle close must not disable the server for the rest of the session. */
describe("MCP idle close failure", () => {
	const connections: McpServerConnection[] = [];

	afterEach(async () => {
		for (const connection of connections.splice(0)) await connection.close();
	});

	function connect(refusals: { left: number }) {
		const opened: ReturnType<typeof fakeMcpServer>[] = [];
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
			isSessionSettled: () => true,
			createTransport: () => {
				const server = fakeMcpServer();
				const close = server.transport.close.bind(server.transport);
				server.transport.close = async () => {
					if (refusals.left > 0) {
						refusals.left--;
						throw new Error("transport refused to close");
					}
					await close();
				};
				opened.push(server);
				return server.transport;
			},
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			onTools: () => {},
		});
		connections.push(connection);
		return { connection, opened };
	}

	const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content[0]?.text;

	it("serves again after reconnect when the idle close was refused once", async () => {
		const { connection, opened } = connect({ left: 1 });
		expect(text(await connection.callTool("echo", {}, {}))).toBe("ok");
		await vi.waitFor(() => expect(connection.state).toBe("failed"), { timeout: 3000 });
		expect(connection.error).toContain("Idle close failed");
		// The latch holds: every call refuses with the same error, and no second helper starts.
		await expect(connection.callTool("echo", {}, {})).rejects.toThrow(/refused/);
		expect(opened).toHaveLength(1);

		await connection.reconnect();
		expect(text(await connection.callTool("echo", {}, {}))).toBe("ok");
		expect(opened).toHaveLength(2);
	});

	it("keeps the server failed while the old transport still refuses to close", async () => {
		const { connection, opened } = connect({ left: Number.POSITIVE_INFINITY });
		await connection.callTool("echo", {}, {});
		await vi.waitFor(() => expect(connection.state).toBe("failed"), { timeout: 3000 });
		await expect(connection.reconnect()).rejects.toThrow(/refused/);
		expect(opened).toHaveLength(1);
		expect(connection.state).toBe("failed");
		await expect(connection.callTool("echo", {}, {})).rejects.toThrow(/refused/);
	});
});
