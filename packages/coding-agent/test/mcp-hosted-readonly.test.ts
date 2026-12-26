import { describe, expect, it } from "vitest";
import { HOSTED_CONFIG_READONLY, isHostedSession } from "../src/extensions/mcp/index.ts";

// RS5-A item 2: a shared host does not write the MCP config (no lock, so no lost updates from the host's own seats).
// The decision is made from the session's env: a seat's ctx.env is its own object, a standalone session's is process.env.
describe("MCP config in a shared host", () => {
	it("is read-only for a hosted session and writable for a standalone one", () => {
		expect(isHostedSession({ HERDR_PANE_ID: "w1:pA" })).toBe(true);
		expect(isHostedSession(process.env)).toBe(false);
		expect(HOSTED_CONFIG_READONLY).toContain("read-only");
		expect(HOSTED_CONFIG_READONLY).not.toMatch(/shared host|seat/);
	});
});
