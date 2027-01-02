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
 *
 * Every session keeps the parsed file in memory, so the cache has limits (see `McpToolCacheBounds`). Over them
 * it drops the servers written longest ago, and a dropped server is a miss like any other.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Tool as McpTool } from "@earendil-works/pi-mcp";
import { writeFileAtomic } from "./atomic-file.ts";
import type { McpServerEntry } from "./config.ts";
import type { ServerSnapshot } from "./runtime.ts";

const CACHE_FILE = "mcp-tools-cache.json";
const CACHE_VERSION = 1;

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export interface McpToolCacheBounds {
	/** Most servers kept. Default: 64. */
	maxEntries?: number;
	/** Most bytes of entries kept, as serialized in the file. Default: 4 MiB. */
	maxBytes?: number;
}

interface CacheFile {
	version: number;
	servers: Record<string, { key: string; snapshot: ServerSnapshot }>;
	/** Server names, the one written longest ago first. The keys of `servers` do not tell: numeric names sort first. */
	order: string[];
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
	/** Servers this session read from the cache. */
	private readonly active = new Set<string>();

	constructor(agentDir: string, bounds: McpToolCacheBounds = {}) {
		this.path = join(agentDir, CACHE_FILE);
		this.maxEntries = Math.max(1, bounds.maxEntries ?? DEFAULT_MAX_ENTRIES);
		this.maxBytes = Math.max(1, bounds.maxBytes ?? DEFAULT_MAX_BYTES);
	}

	private load(): CacheFile {
		if (this.data) return this.data;
		this.data = { version: CACHE_VERSION, servers: {}, order: [] };
		try {
			if (existsSync(this.path)) {
				const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<CacheFile>;
				if (parsed.version === CACHE_VERSION && typeof parsed.servers === "object" && parsed.servers !== null) {
					// Limits this session's copy; the file itself shrinks with the next write.
					const data = {
						version: CACHE_VERSION,
						servers: parsed.servers,
						order: Array.isArray(parsed.order) ? parsed.order : [],
					};
					this.prune(data);
					this.data = data;
				}
			}
		} catch {
			// An unreadable cache is an empty one.
		}
		return this.data;
	}

	/**
	 * Drop entries until both limits hold, the one written longest ago first. Entries this session read stay,
	 * even over the limits: its project uses them, and its next session would have to start those servers again.
	 */
	private prune(data: CacheFile): void {
		// Seeding the map in write order fixes its order; files of older releases have none and use the key order.
		const sizes = new Map<string, number>();
		for (const name of data.order) {
			if (typeof name === "string" && Object.hasOwn(data.servers, name)) sizes.set(name, 0);
		}
		let bytes = 0;
		for (const [name, value] of Object.entries(data.servers)) {
			const size = Buffer.byteLength(JSON.stringify(value));
			if (size > this.maxBytes) {
				// It can never fit, and dropping by age would remove every older server before it.
				delete data.servers[name];
				sizes.delete(name);
				continue;
			}
			sizes.set(name, size);
			bytes += size;
		}
		for (const [name, size] of sizes) {
			if (sizes.size <= this.maxEntries && bytes <= this.maxBytes) break;
			if (this.active.has(name)) continue;
			delete data.servers[name];
			sizes.delete(name);
			bytes -= size;
		}
		data.order = [...sizes.keys()];
	}

	get(entry: McpServerEntry): ServerSnapshot | undefined {
		const hit = this.load().servers[entry.name];
		if (!hit || hit.key !== startKey(entry) || !isSnapshot(hit.snapshot)) return undefined;
		this.active.add(entry.name);
		return hit.snapshot;
	}

	/** Record a connection's tools. Never throws: the cache is an optimisation. */
	set(entry: McpServerEntry, snapshot: ServerSnapshot): void {
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			// Other sessions write this file too: read it again right before the write so their entries are kept (a race can still lose one).
			this.data = undefined;
			const data = this.load();
			const key = startKey(entry);
			const known = data.servers[entry.name];
			if (known && known.key === key && JSON.stringify(known.snapshot) === JSON.stringify(snapshot)) return;
			// It becomes the newest entry, also in key order, the only order that older releases keep.
			delete data.servers[entry.name];
			data.servers[entry.name] = { key, snapshot };
			data.order = data.order.filter((name) => name !== entry.name);
			data.order.push(entry.name);
			this.prune(data);
			// Not keyed by the pid (the sessions of a shared host are one process); created exclusively and synced.
			writeFileAtomic(this.path, `${JSON.stringify(data)}\n`);
		} catch {
			// Not writable: the next session connects at startup again.
		}
	}
}
