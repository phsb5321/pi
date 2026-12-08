/**
 * The tool lists of `lazy` MCP servers, kept on disk so a session can register their tools without
 * starting them.
 *
 * Problem: every seat starts every configured MCP server to learn its tools, and most seats never call
 * them; 49 of 498 seats held 4.5 GiB of helper RSS in one measurement. Solution: a `lazy` server's tool
 * list from its last connection is read from `mcp-tools-cache.json`; the server starts on its first call.
 *
 * An entry is keyed by the server name and a hash of what starts it (command, args, env, cwd, or url),
 * so a new build of the server (a new store path) or an edited config is a miss and the server connects
 * once at startup to refill the entry. A damaged or unreadable file is an empty cache.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Tool as McpTool } from "@earendil-works/pi-mcp";
import type { McpServerEntry } from "./config.ts";
import type { ServerSnapshot } from "./runtime.ts";

const CACHE_FILE = "mcp-tools-cache.json";
const CACHE_VERSION = 1;

/** Most servers kept in the cache. The least recently written cold entry is dropped first. */
const DEFAULT_MAX_ENTRIES = 64;
/** Most bytes of serialized entries kept in the cache, counted on the form that is written. */
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export interface McpToolCacheBounds {
	/** Most servers kept; default 64. */
	maxEntries?: number;
	/** Most serialized bytes kept; default 4 MiB. */
	maxBytes?: number;
}

interface CacheFile {
	version: number;
	servers: Record<string, { key: string; snapshot: ServerSnapshot }>;
}

/** What starts the server: anything that changes it makes the cached tools untrustworthy. */
export function startKey(entry: McpServerEntry): string {
	const { config } = entry;
	const startup =
		"url" in config
			? { url: config.url }
			: { command: config.command, args: config.args ?? [], env: config.env ?? {}, cwd: config.cwd ?? "" };
	return createHash("sha256").update(JSON.stringify(startup)).digest("hex").slice(0, 24);
}

function isSnapshot(value: unknown): value is ServerSnapshot {
	if (typeof value !== "object" || value === null) return false;
	const { tools, hasResources, instructions } = value as Partial<ServerSnapshot>;
	return (
		Array.isArray(tools) &&
		tools.every((tool) => typeof tool === "object" && tool !== null && typeof (tool as McpTool).name === "string") &&
		typeof hasResources === "boolean" &&
		(instructions === undefined || typeof instructions === "string")
	);
}

export class McpToolCache {
	private readonly path: string;
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private data: CacheFile | undefined;
	/** Servers this process read: their tool list came from the cache, so they are never evicted here. */
	private readonly active = new Set<string>();

	constructor(agentDir: string, bounds: McpToolCacheBounds = {}) {
		this.path = join(agentDir, CACHE_FILE);
		this.maxEntries = Math.max(1, bounds.maxEntries ?? DEFAULT_MAX_ENTRIES);
		this.maxBytes = Math.max(1, bounds.maxBytes ?? DEFAULT_MAX_BYTES);
	}

	private load(): CacheFile {
		if (this.data) return this.data;
		this.data = { version: CACHE_VERSION, servers: {} };
		try {
			if (existsSync(this.path)) {
				const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<CacheFile>;
				if (parsed.version === CACHE_VERSION && typeof parsed.servers === "object" && parsed.servers !== null) {
					this.data.servers = parsed.servers;
				}
			}
		} catch {
			// An unreadable cache is an empty one.
		}
		// Bound what this process retains, even when it only reads. A read never writes the file.
		this.prune(this.data);
		return this.data;
	}

	/**
	 * Drop cold entries until the cache fits both bounds. Key order is write order, so the front is the
	 * least recently written. An entry this process read is never dropped here: its tool list is what this
	 * session registered without starting the server. An entry this process only wrote is cold, because
	 * that session already holds the tools from the live connection.
	 */
	private prune(data: CacheFile): void {
		const sizes = new Map<string, number>();
		let bytes = 0;
		for (const [name, value] of Object.entries(data.servers)) {
			const size = Buffer.byteLength(JSON.stringify(value));
			sizes.set(name, size);
			bytes += size;
		}
		let entries = sizes.size;
		for (const name of Object.keys(data.servers)) {
			if (entries <= this.maxEntries && bytes <= this.maxBytes) break;
			if (this.active.has(name)) continue;
			delete data.servers[name];
			entries -= 1;
			bytes -= sizes.get(name) ?? 0;
		}
	}

	get(entry: McpServerEntry): ServerSnapshot | undefined {
		const hit = this.load().servers[entry.name];
		if (!hit || hit.key !== startKey(entry) || !isSnapshot(hit.snapshot)) return undefined;
		this.active.add(entry.name);
		return hit.snapshot;
	}

	/** Record a connection's tools. Never throws: the cache is an optimisation. */
	set(entry: McpServerEntry, snapshot: ServerSnapshot): void {
		// Other sessions write this file too: read it again so their entries are kept.
		this.data = undefined;
		const data = this.load();
		const key = startKey(entry);
		const known = data.servers[entry.name];
		if (known && known.key === key && JSON.stringify(known.snapshot) === JSON.stringify(snapshot)) return;
		// Re-insert, so key order stays write order and the front stays the least recently written.
		delete data.servers[entry.name];
		data.servers[entry.name] = { key, snapshot };
		this.prune(data);
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			const temp = `${this.path}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
			renameSync(temp, this.path);
		} catch {
			// Not writable: the next session connects at startup again.
		}
	}
}
