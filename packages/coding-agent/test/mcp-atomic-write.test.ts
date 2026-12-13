import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { addMcpServerConfig, removeMcpServerConfig, updateMcpServerConfig } from "../src/extensions/mcp/config.ts";
import { McpToolCache } from "../src/extensions/mcp/tool-cache.ts";

// Record every write and rename of the module under test, then run the real function.
const writes: string[] = [];
const renames: Array<{ from: string; to: string }> = [];
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		writeFileSync: (path: unknown, ...rest: unknown[]) => {
			writes.push(String(path));
			return (actual.writeFileSync as (...a: unknown[]) => void)(path, ...rest);
		},
		renameSync: (from: unknown, to: unknown) => {
			renames.push({ from: String(from), to: String(to) });
			return actual.renameSync(from as string, to as string);
		},
	};
});

const dirs: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), "mcp-atomic-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	writes.length = 0;
	renames.length = 0;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const entry = (name: string): McpServerEntry =>
	({ name, config: { command: "node", args: [name] }, scope: "user" }) as unknown as McpServerEntry;
const snapshot = { tools: [{ name: "echo", inputSchema: { type: "object" } }], hasResources: false } as never;

// A shared host runs many sessions in ONE process, so process.pid is not a per-session key and a session that
// dies (or is read) mid-write must never leave a half file at the path other sessions read.
describe("MCP files that every session of a host reads are replaced atomically", () => {
	it("the tool cache writes a temp name that is not keyed by the shared pid and differs per write", () => {
		const dir = scratch();
		const cache = new McpToolCache(dir);
		cache.set(entry("a"), snapshot);
		cache.set(entry("b"), snapshot);
		new McpToolCache(dir).set(entry("c"), snapshot); // a second session of the same process
		const temps = renames.map((r) => r.from);
		expect(temps).toHaveLength(3);
		expect(temps.every((t) => !t.includes(`.${process.pid}.`))).toBe(true);
		expect(new Set(temps).size).toBe(3);
		expect(Object.keys(JSON.parse(readFileSync(join(dir, "mcp-tools-cache.json"), "utf8")).servers).sort()).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("an mcp.json edit is written to a sibling temp and renamed over the file", () => {
		const dir = scratch();
		const path = join(dir, "mcp.json");
		writeFileSync(path, '{\n    "mcpServers": {}\n}\n', { mode: 0o640 });
		chmodSync(path, 0o640);
		writes.length = 0; // setup is not under test
		addMcpServerConfig(path, "fixture", { command: "node", args: ["x"] });
		expect(writes).not.toContain(path); // never an in-place write of the shared file
		expect(renames).toHaveLength(1);
		expect(renames[0]?.to).toBe(path);
		expect(renames[0]?.from).not.toBe(path);
		expect(renames[0]?.from.startsWith(`${path}.`) && renames[0].from.endsWith(".tmp")).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8")).mcpServers.fixture.command).toBe("node");
		expect(readFileSync(path, "utf8")).toContain('\n        "fixture"'); // indentation kept (4 spaces)
		expect(statSync(path).mode & 0o777).toBe(0o640); // mode kept
		expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		updateMcpServerConfig(path, "fixture", { enabled: false });
		expect(removeMcpServerConfig(path, "fixture")).toBe(true);
		expect(renames).toHaveLength(3);
		expect(writes).not.toContain(path);
	});

	it("an mcp.json reached through a symlink keeps the link and updates its target", () => {
		const dir = scratch();
		const real = join(dir, "real.json");
		const link = join(dir, "mcp.json");
		writeFileSync(real, "{}\n");
		symlinkSync(real, link);
		addMcpServerConfig(link, "fixture", { command: "node" });
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readlinkSync(link)).toBe(real);
		expect(JSON.parse(readFileSync(real, "utf8")).mcpServers.fixture.command).toBe("node");
	});

	it("a failed temp write leaves the original file intact and no temp behind", () => {
		const dir = scratch();
		const path = join(dir, "mcp.json");
		const original = '{"mcpServers":{"keep":{"command":"x"}}}\n';
		writeFileSync(path, original);
		chmodSync(dir, 0o500); // the temp cannot be created
		try {
			expect(() => addMcpServerConfig(path, "fixture", { command: "node" })).toThrow();
		} finally {
			chmodSync(dir, 0o700);
		}
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(readdirSync(dir)).toEqual(["mcp.json"]);
	});
});
