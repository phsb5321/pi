/**
 * RS4 item 4: the MCP files that every session of a host (and every other host of the user) reads change through a locked
 * read-modify-write, keep their mode, and never write through a pre-planted temp name.
 */
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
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
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const here = path.dirname(fileURLToPath(import.meta.url));
const configModule = path.join(here, "../src/extensions/mcp/config.ts");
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

// A child process that adds `count` servers named `<prefix>-<n>` as soon as the go file exists.
const WRITER = `
import { existsSync } from "node:fs";
const [file, go, prefix, count] = process.argv.slice(2);
const { addMcpServerConfig } = await import(${JSON.stringify(configModule)});
while (!existsSync(go)) await new Promise((r) => setTimeout(r, 1));
for (let i = 0; i < Number(count); i++) addMcpServerConfig(file, prefix + "-" + i, { command: "node" });
`;

function runWriters(file: string, go: string, prefixes: string[], count: number): Promise<number[]> {
	const script = path.join(path.dirname(file), "writer.mjs");
	writeFileSync(script, WRITER);
	return Promise.all(
		prefixes.map(
			(prefix) =>
				new Promise<number>((resolve) => {
					const child = spawn(
						process.execPath,
						[
							"--experimental-strip-types",
							"--conditions=source",
							"--no-warnings",
							script,
							file,
							go,
							prefix,
							String(count),
						],
						{ stdio: "ignore", env: process.env },
					);
					child.on("exit", (code) => resolve(code ?? -1));
				}),
		),
	);
}

describe("MCP config and tool cache: locked, mode-preserving, exclusive writes", () => {
	it("three processes updating different servers at once all keep their updates", async () => {
		const dir = makeDir();
		const file = path.join(dir, "mcp.json");
		writeFileSync(file, "{}\n");
		const go = path.join(dir, "go");
		const running = runWriters(file, go, ["a", "b", "c"], 30);
		await new Promise((r) => setTimeout(r, 1500)); // children loaded and waiting at the barrier
		writeFileSync(go, "");
		const codes = await running;
		expect(codes).toEqual([0, 0, 0]);
		const servers = Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers);
		expect(servers.length).toBe(90);
		expect(readdirSync(dir).sort()).toEqual(["go", "mcp.json", "writer.mjs"]); // no temp, no lock left
	}, 60_000);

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
	});

	it("the tool cache removes its temp when the rename fails", () => {
		const dir = makeDir();
		mkdirSync(path.join(dir, "mcp-tools-cache.json")); // a directory where the file belongs: the rename fails
		new McpToolCache(dir).set(cacheEntry("a"), oneTool);
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		expect(existsSync(path.join(dir, "mcp-tools-cache.json"))).toBe(true);
	});
});
