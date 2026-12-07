/**
 * A fake MCP server over an in-memory transport pair: it answers the handshake, lists one tool and
 * answers every call. Shared by the PORT-HARDEN idle-close suites, so both drive the same server.
 */
import { type JsonRpcMessage, LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair, type InMemoryTransport } from "@earendil-works/pi-mcp/testing";

/** The idle timeout the fixtures use: short enough to test, long enough to be deterministic. */
export const MCP_FIXTURE_IDLE_MS = 100;

export interface FakeMcpServer {
	/** The transport the MCP client uses. */
	readonly transport: InMemoryTransport;
	/**
	 * The server end of the pair. Closing the client closes the peer exactly once, so a spy on the
	 * peer's close counts real closes (the client's own close is called twice by the pair).
	 */
	readonly peer: InMemoryTransport;
}

export function fakeMcpServer(): FakeMcpServer {
	const pair = createInMemoryTransportPair();
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const response: JsonRpcMessage =
			message.method === "initialize"
				? {
						jsonrpc: "2.0",
						id: message.id,
						result: {
							protocolVersion: LATEST_PROTOCOL_VERSION,
							capabilities: { tools: {} },
							serverInfo: { name: "fixture", version: "1.0.0" },
						},
					}
				: message.method === "tools/list"
					? {
							jsonrpc: "2.0",
							id: message.id,
							result: {
								tools: [
									{ name: "echo", description: "Echoes.", inputSchema: { type: "object", properties: {} } },
								],
							},
						}
					: { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "ok" }] } };
		queueMicrotask(() => void pair.server.send(response));
	});
	void pair.server.start();
	return { transport: pair.client, peer: pair.server };
}
