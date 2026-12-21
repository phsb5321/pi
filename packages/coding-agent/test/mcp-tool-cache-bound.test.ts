import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import type { ServerSnapshot } from "../src/extensions/mcp/runtime.ts";
import { McpToolCache, startKey } from "../src/extensions/mcp/tool-cache.ts";

// RAM-47: the lazy-server tool cache had no bound. Every server name ever connected kept its snapshot
// in the file and in every session that read it. The bound evicts the server written longest ago, unless
// this session read it; an evicted server connects once and is cached again.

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
	it("keeps 64 servers and 4 MiB by default, also from a file that an older release wrote", () => {
		/** Names a session still finds after an older release cached `count` servers, all with `cached`. */
		const found = (count: number, cached: ServerSnapshot): string[] => {
			const dir = agentDir();
			const entries = Array.from({ length: count }, (_, index) => entry(`srv-${index}`));
			const servers = Object.fromEntries(entries.map((e) => [e.name, { key: startKey(e), snapshot: cached }]));
			writeFileSync(join(dir, "mcp-tools-cache.json"), JSON.stringify({ version: 1, servers }));
			const cache = new McpToolCache(dir);
			return entries.filter((e) => cache.get(e)).map((e) => e.name);
		};
		const newest = (count: number, of: number) =>
			Array.from({ length: count }, (_, index) => `srv-${of - count + index}`);

		expect(found(500, snapshot(1))).toEqual(newest(64, 500));
		// 40 entries of 100 KiB and a little fit in 4 MiB, 41 do not.
		expect(found(60, snapshot(1, 100 * 1024))).toEqual(newest(40, 60));
	});

	it("evicts the server written longest ago at the entry bound, and its next read is a miss", () => {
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

	it("evicts numeric names in write order after reopening, not in object key order", () => {
		const dir = agentDir();
		const bounds = { maxEntries: 2 };
		const cache = new McpToolCache(dir, bounds);
		cache.set(entry("10"), snapshot(1));
		cache.set(entry("2"), snapshot(2));

		// Don't read before eviction: a successful read would pin the entry.
		const reopened = new McpToolCache(dir, bounds);
		reopened.set(entry("alpha"), snapshot(3));
		expect(reopened.get(entry("10"))).toBeUndefined();
		expect(reopened.get(entry("2"))?.tools).toHaveLength(2);
		expect(reopened.get(entry("alpha"))?.tools).toHaveLength(3);

		// A changed numeric entry becomes newest, even across another reopen.
		new McpToolCache(dir, bounds).set(entry("2"), snapshot(4));
		const latest = new McpToolCache(dir, { maxEntries: 1 });
		expect(latest.get(entry("alpha"))).toBeUndefined();
		expect(latest.get(entry("2"))?.tools).toHaveLength(4);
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

	it("drops a server that is larger than the byte bound on its own, and keeps the others", () => {
		const dir = agentDir();
		const bounds = { maxBytes: 4096 };
		const cache = new McpToolCache(dir, bounds);
		cache.set(entry("alpha"), snapshot(1));
		cache.set(entry("bravo"), snapshot(2));
		cache.set(entry("huge"), snapshot(1, 5000));
		expect(Object.keys(readFile(dir).servers)).toEqual(["alpha", "bravo"]);

		// A list that outgrows the bound is dropped even after a read, and its older list is not served.
		expect(cache.get(entry("bravo"))?.tools).toHaveLength(2);
		cache.set(entry("bravo"), snapshot(1, 5000));
		expect(cache.get(entry("bravo"))).toBeUndefined();
		expect(Object.keys(readFile(dir).servers)).toEqual(["alpha"]);
	});

	it("never evicts a server this session read", () => {
		const dir = agentDir();
		const cache = new McpToolCache(dir, { maxEntries: 1 });

		cache.set(entry("alpha"), snapshot(1));
		// The session registered alpha's tools from the cache, so its project uses that server.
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
