/**
 * RS4 item 4, narrowed by RS5-A item 2: the MCP files that every session of a host reads are replaced atomically, keep their mode under any
 * umask and never write through a pre-planted temp name. (There is no lock: a shared host does not write the MCP config at all.)
 */
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../src/extensions/mcp/atomic-file.ts";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { addMcpServerConfig } from "../src/extensions/mcp/config.ts";
import { McpToolCache } from "../src/extensions/mcp/tool-cache.ts";

// A fixed "random" name, so a test can plant that temp name before the write.
vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return {
		...actual,
		randomBytes: (size: number) => (globalThis.__rs4FixedRandom ? Buffer.alloc(size, 7) : actual.randomBytes(size)),
	};
});
declare global {
	var __rs4FixedRandom: boolean | undefined;
}

const created: string[] = [];
function makeDir(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mcp-lock-"));
	created.push(dir);
	return dir;
}
afterEach(() => {
	globalThis.__rs4FixedRandom = undefined;
	while (created.length > 0) rmSync(created.pop() as string, { recursive: true, force: true });
});

const cacheEntry = (name: string) =>
	({ name, config: { command: "node", args: [name] }, scope: "user" }) as unknown as McpServerEntry;
const oneTool = { tools: [{ name: "ping", inputSchema: { type: "object" } }], hasResources: false } as never;

describe("MCP config and tool cache: locked, mode-preserving, exclusive writes", () => {
	it("keeps the file's mode under a restrictive umask", () => {
		const dir = makeDir();
		const file = path.join(dir, "mcp.json");
		writeFileSync(file, "{}\n");
		chmodSync(file, 0o644);
		const old = process.umask(0o077);
		try {
			addMcpServerConfig(file, "x", { command: "node" });
		} finally {
			process.umask(old);
		}
		expect(statSync(file).mode & 0o777).toBe(0o644);
	});

	it("the tool cache never writes through a planted temp name (exclusive create)", () => {
		const dir = makeDir();
		const victim = path.join(dir, "victim.txt");
		writeFileSync(victim, "untouched");
		const cachePath = path.join(dir, "mcp-tools-cache.json");
		symlinkSync(victim, `${cachePath}.070707070707.tmp`);
		globalThis.__rs4FixedRandom = true;
		new McpToolCache(dir).set(cacheEntry("a"), oneTool);
		expect(readFileSync(victim, "utf8")).toBe("untouched");
		expect(lstatSync(`${cachePath}.070707070707.tmp`).isSymbolicLink()).toBe(true); // and the planted name is still there
	});

	it("a failed exclusive open does not unlink the file that is already at the temp name (RS6-A item 4)", () => {
		const dir = makeDir();
		const target = path.join(dir, "mcp.json");
		const planted = `${target}.070707070707.tmp`;
		writeFileSync(planted, "someone else's file");
		globalThis.__rs4FixedRandom = true;
		expect(() => writeFileAtomic(target, "{}\n")).toThrow(/EEXIST/);
		expect(readFileSync(planted, "utf8")).toBe("someone else's file");
		expect(existsSync(target)).toBe(false);
	});

	it("the tool cache removes its temp when the rename fails", () => {
		const dir = makeDir();
		mkdirSync(path.join(dir, "mcp-tools-cache.json")); // a directory where the file belongs: the rename fails
		new McpToolCache(dir).set(cacheEntry("a"), oneTool);
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		expect(existsSync(path.join(dir, "mcp-tools-cache.json"))).toBe(true);
	});
});
