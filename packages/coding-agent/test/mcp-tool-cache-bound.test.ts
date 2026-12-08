import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import type { ServerSnapshot } from "../src/extensions/mcp/runtime.ts";
import { McpToolCache } from "../src/extensions/mcp/tool-cache.ts";

// RAM-47: the lazy-server tool cache had no bound. Every server name ever connected kept its snapshot
// in the file and in the process that read it, with no entry cap and no byte cap. The bound evicts the
// least recently written cold entry; the server then reconnects once and refills it.

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-mcp-tool-cache-"));
	dirs.push(dir);
	return dir;
}

function entry(name: string, command = `run-${name}`): McpServerEntry {
	return { name, config: { command }, source: "test" };
}

function snapshot(toolCount: number, descriptionBytes = 0): ServerSnapshot {
	const description = "d".repeat(descriptionBytes);
	return {
		tools: Array.from({ length: toolCount }, (_, index) => ({
			name: `tool-${index}`,
			description: description || undefined,
			inputSchema: { type: "object", properties: {} },
		})),
		hasResources: false,
	};
}

function readFile(dir: string): {
	version: number;
	servers: Record<string, { key: string; snapshot: ServerSnapshot }>;
} {
	return JSON.parse(readFileSync(join(dir, "mcp-tools-cache.json"), "utf8"));
}

describe("MCP tool cache bounds (RAM-47)", () => {
	it("evicts the least recently written cold server at the entry bound, and its next read is a miss", () => {
		const dir = agentDir();
		const cache = new McpToolCache(dir, { maxEntries: 2 });

		cache.set(entry("alpha"), snapshot(1));
		cache.set(entry("bravo"), snapshot(2));
		cache.set(entry("charlie"), snapshot(3));

		expect(Object.keys(readFile(dir).servers)).toEqual(["bravo", "charlie"]);
		// The evicted entry is gone from the file and from this process: the server reconnects and refills it.
		expect(cache.get(entry("alpha"))).toBeUndefined();
		expect(cache.get(entry("bravo"))?.tools).toHaveLength(2);
		expect(cache.get(entry("charlie"))?.tools).toHaveLength(3);
	});

	it("evicts at the byte bound, counted on the serialized entry it writes", () => {
		const dir = agentDir();
		const valueBytes = Buffer.byteLength(JSON.stringify({ key: "k".repeat(24), snapshot: snapshot(4, 512) }));
		const cache = new McpToolCache(dir, { maxBytes: valueBytes });

		cache.set(entry("srv-a"), snapshot(4, 512));
		cache.set(entry("srv-b"), snapshot(4, 512));
		cache.set(entry("srv-c"), snapshot(4, 512));

		const servers = readFile(dir).servers;
		expect(Object.keys(servers)).toEqual(["srv-c"]);
		// One entry's worth of payload, not three.
		expect(Buffer.byteLength(JSON.stringify(servers))).toBeLessThan(2 * valueBytes);
	});

	it("never evicts a server this process read, so no registered tool list is lost", () => {
		const dir = agentDir();
		const cache = new McpToolCache(dir, { maxEntries: 1 });

		cache.set(entry("alpha"), snapshot(1));
		// The session registered alpha's tools from the cache: that entry is active context, not cold.
		expect(cache.get(entry("alpha"))?.tools).toHaveLength(1);

		cache.set(entry("bravo"), snapshot(2));
		cache.set(entry("charlie"), snapshot(3));

		expect(Object.keys(readFile(dir).servers)).toEqual(["alpha"]);
		expect(cache.get(entry("alpha"))?.tools).toHaveLength(1);
	});

	it("serves no stale snapshot: a changed start is a miss, and an evicted entry is not served from memory", () => {
		const dir = agentDir();
		const first = new McpToolCache(dir, { maxEntries: 1 });

		first.set(entry("alpha", "run-v1"), snapshot(1));
		// The same server started by something else: the cached tools are untrustworthy.
		expect(first.get(entry("alpha", "run-v2"))).toBeUndefined();
		expect(first.get(entry("alpha", "run-v1"))?.tools).toHaveLength(1);

		// A second process, which never read alpha, writes bravo: alpha is cold there and is evicted.
		const second = new McpToolCache(dir, { maxEntries: 1 });
		second.set(entry("bravo"), snapshot(2));
		expect(second.get(entry("alpha", "run-v1"))).toBeUndefined();
		expect(readFile(dir).servers.alpha).toBeUndefined();

		// The rehydration records the new start, and the old start stays a miss.
		second.set(entry("alpha", "run-v2"), snapshot(5));
		expect(second.get(entry("alpha", "run-v2"))?.tools).toHaveLength(5);
		expect(second.get(entry("alpha", "run-v1"))).toBeUndefined();
	});

	it("keeps an unreadable file an empty cache, and a reloading process holds at most the bound", () => {
		const dir = agentDir();
		writeFileSync(join(dir, "mcp-tools-cache.json"), "{not json");
		const cache = new McpToolCache(dir, { maxEntries: 1 });

		expect(cache.get(entry("alpha"))).toBeUndefined();
		cache.set(entry("alpha"), snapshot(1));
		cache.set(entry("bravo"), snapshot(2));

		// A second process reads the same file and retains at most the bound.
		const reloaded = new McpToolCache(dir, { maxEntries: 1 });
		expect(reloaded.get(entry("bravo"))?.tools).toHaveLength(2);
		expect(reloaded.get(entry("alpha"))).toBeUndefined();
	});
});
