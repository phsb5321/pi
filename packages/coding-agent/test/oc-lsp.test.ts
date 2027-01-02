/** LSP framing, the client against a real spawned mock server, the manager, and the formatters. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LspClient, type LspServerConfig } from "../src/extensions/lsp/client.ts";
import { formatDefinition, formatDiagnostics, formatHover } from "../src/extensions/lsp/format.ts";
import { encodeMessage, LspFramer } from "../src/extensions/lsp/framing.ts";
import { languageIdForPath } from "../src/extensions/lsp/languages.ts";
import { LspManager } from "../src/extensions/lsp/manager.ts";
import { normalizeUri, pathToUri, severityLabel } from "../src/extensions/lsp/protocol.ts";

function trackDir(dirs: string[], prefix: string): string {
	const created = mkdtempSync(join(tmpdir(), `${prefix}${dirs.length}-`));
	dirs.unshift(created);
	return created;
}

const MOCK_SERVER = fileURLToPath(new URL("./fixtures/mock-lsp-server.mjs", import.meta.url));

function mockConfig(flags: string[] = [], id = "mock"): LspServerConfig {
	return { id, command: process.execPath, args: [MOCK_SERVER, ...flags], extensions: [".foo"] };
}

describe("LSP framing", () => {
	it("measures Content-Length in UTF-8 bytes, not characters", () => {
		const frame = encodeMessage({ text: "héllo 🚀" });
		const header = frame.subarray(0, frame.indexOf("\r\n\r\n")).toString("ascii");
		const body = JSON.stringify({ text: "héllo 🚀" });
		expect(header).toBe(`Content-Length: ${Buffer.byteLength(body, "utf8")}`);
		expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(body.length);
	});

	it("reassembles a message fed one byte at a time", () => {
		const framer = new LspFramer();
		const frame = encodeMessage({ id: 1, method: "héllo 🚀" });
		const messages: string[] = [];
		for (const byte of frame) messages.push(...framer.feed(Buffer.from([byte])));
		expect(messages).toEqual([JSON.stringify({ id: 1, method: "héllo 🚀" })]);
	});

	it("keeps multibyte characters whole when the body is split mid-character", () => {
		const framer = new LspFramer();
		const frame = encodeMessage({ text: "日本語" });
		const cut = frame.length - 4;
		expect(framer.feed(frame.subarray(0, cut))).toEqual([]);
		expect(framer.feed(frame.subarray(cut))).toEqual([JSON.stringify({ text: "日本語" })]);
	});

	it("returns both messages when one chunk holds two", () => {
		const framer = new LspFramer();
		const chunk = Buffer.concat([encodeMessage({ n: 1 }), encodeMessage({ n: 2 })]);
		expect(framer.feed(chunk)).toEqual(['{"n":1}', '{"n":2}']);
	});

	it("waits while only part of the header has arrived", () => {
		const framer = new LspFramer();
		expect(framer.feed(Buffer.from("Content-Len", "ascii"))).toEqual([]);
		expect(framer.feed(Buffer.from('gth: 7\r\n\r\n{"n":1}', "ascii"))).toEqual(['{"n":1}']);
	});

	it("accepts a case-insensitive header name and an extra Content-Type header", () => {
		const framer = new LspFramer();
		const raw = 'content-LENGTH: 7\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n{"n":1}';
		expect(framer.feed(Buffer.from(raw, "ascii"))).toEqual(['{"n":1}']);
	});

	it("rejects a header block without a usable Content-Length", () => {
		const framer = new LspFramer();
		expect(() => framer.feed(Buffer.from("Content-Type: text\r\n\r\n{}", "ascii"))).toThrow(/Content-Length/);
	});
});

describe("LSP formatting", () => {
	function range(line: number, character = 0) {
		return { start: { line, character }, end: { line, character: character + 3 } };
	}

	it("sorts by severity, shows 1-based positions and keeps the code", () => {
		const text = formatDiagnostics([
			{
				path: "/w/a.ts",
				diagnostics: [
					{ range: range(4, 2), severity: 2, code: "W1", message: "slow" },
					{ range: range(0, 0), severity: 1, code: 2322, message: "boom" },
				],
			},
		]);
		expect(text).toBe("/w/a.ts:1:1 [error] 2322 boom\n/w/a.ts:5:3 [warning] W1 slow");
	});

	it("drops diagnostics below minSeverity and reports nothing when none are left", () => {
		const files = [{ path: "/w/a.ts", diagnostics: [{ range: range(0), severity: 3, message: "note" }] }];
		expect(formatDiagnostics(files, { minSeverity: 2 })).toBe("");
		expect(formatDiagnostics(files, { minSeverity: 3 })).toBe("/w/a.ts:1:1 [info] note");
	});

	it("caps per file and in total, and counts what it left out", () => {
		const many = Array.from({ length: 5 }, (_unused, index) => ({
			range: range(index),
			severity: 1,
			message: `m${index}`,
		}));
		const text = formatDiagnostics([{ path: "/w/a.ts", diagnostics: many }], { maxPerFile: 2 });
		expect(text).toBe("/w/a.ts:1:1 [error] m0\n/w/a.ts:2:1 [error] m1\n... 3 more not shown");
		const total = formatDiagnostics(
			[
				{ path: "/w/b.ts", diagnostics: many },
				{ path: "/w/a.ts", diagnostics: many },
			],
			{ maxTotal: 1 },
		);
		expect(total.split("\n")).toEqual(["/w/a.ts:1:1 [error] m0", "... 9 more not shown"]);
	});

	it("flattens a multi-line diagnostic message onto one line", () => {
		const files = [{ path: "/w/a.ts", diagnostics: [{ range: range(0), severity: 1, message: "one\n  two" }] }];
		expect(formatDiagnostics(files)).toBe("/w/a.ts:1:1 [error] one two");
	});

	it("reads hover text from MarkupContent, a plain string and a MarkedString array", () => {
		expect(formatHover({ contents: { kind: "markdown", value: " text " } })).toBe("text");
		expect(formatHover({ contents: "plain" })).toBe("plain");
		expect(formatHover({ contents: { language: "ts", value: "const a = 1" } })).toBe("```ts\nconst a = 1\n```");
		expect(formatHover({ contents: ["first", { language: "ts", value: "x" }] })).toBe("first\n\n```ts\nx\n```");
		expect(formatHover(null)).toBe("");
	});

	it("reads definition targets from a Location, a Location array and a LocationLink array", () => {
		const target = { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } };
		const whole = { start: { line: 0, character: 0 }, end: target.end };
		const uri = pathToUri("/w/a.ts");
		expect(formatDefinition({ uri, range: target })).toEqual(["/w/a.ts:3:5"]);
		expect(formatDefinition([{ uri, range: target }])).toEqual(["/w/a.ts:3:5"]);
		const link = { targetUri: uri, targetRange: whole, targetSelectionRange: target };
		expect(formatDefinition([link])).toEqual(["/w/a.ts:3:5"]);
		// Without a selection range the whole target range is used.
		expect(formatDefinition([{ targetUri: uri, targetRange: target }])).toEqual(["/w/a.ts:3:5"]);
		expect(formatDefinition(null)).toEqual([]);
	});

	it("names severities and language ids", () => {
		expect([1, 2, 3, 4, undefined].map((severity) => severityLabel(severity))).toEqual([
			"error",
			"warning",
			"info",
			"hint",
			"error",
		]);
		expect(languageIdForPath("/w/a.tsx")).toBe("typescriptreact");
		expect(languageIdForPath("/w/a.PY")).toBe("python");
		expect(languageIdForPath("/w/a.foo")).toBe("plaintext");
	});

	it("spells a file URI the way pathToUri does", () => {
		const path = process.platform === "win32" ? "C:\\w\\a b.ts" : "/w/a b.ts";
		expect(normalizeUri(pathToUri(path).replace("%20", " "))).toBe(pathToUri(path));
		expect(normalizeUri("untitled:Untitled-1")).toBe("untitled:Untitled-1");
	});
});

describe("LspClient against the mock server", () => {
	const clients: LspClient[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		const toStop = clients.splice(0, clients.length).reverse();
		await Promise.allSettled(toStop.map((client) => client.stop()));
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function workspace(): string {
		return trackDir(dirs, "lsp-client-");
	}

	async function started(flags: string[] = [], root = workspace()): Promise<LspClient> {
		const client = new LspClient({ config: mockConfig(flags), root, initializeTimeoutMs: 5_000 });
		clients.push(client);
		await client.start();
		return client;
	}

	it("completes the initialize handshake", async () => {
		const client = await started();
		expect(client.supportsPullDiagnostics).toBe(false);
		expect(client.exitInfo).toBeUndefined();
	});

	it("receives pushed diagnostics after didOpen", async () => {
		const root = workspace();
		const file = join(root, "a.foo");
		writeFileSync(file, "ok\nERROR: boom\nWARN: slow\n");
		const client = await started([], root);
		client.openDocument(file, "plaintext", "ok\nERROR: boom\nWARN: slow\n");
		const diagnostics = await client.waitForDiagnostics(pathToUri(file), { timeoutMs: 5_000 });
		expect(diagnostics.map((d) => [d.severity, d.message])).toEqual([
			[1, "boom"],
			[2, "slow"],
		]);
		expect(client.knownDiagnostics(file)).toHaveLength(2);
		client.closeDocument(file);
		expect(client.knownDiagnostics(file)).toEqual([]);
	});

	it("re-publishes after a change and resolves immediately while they are fresh", async () => {
		const root = workspace();
		const file = join(root, "a.foo");
		const client = await started([], root);
		client.openDocument(file, "plaintext", "ERROR: first\n");
		await client.waitForDiagnostics(pathToUri(file), { timeoutMs: 5_000 });
		client.changeDocument(file, "clean\n");
		expect(await client.waitForDiagnostics(pathToUri(file), { timeoutMs: 5_000 })).toEqual([]);
		// Still fresh: no new publication is needed, so this resolves from the cache.
		expect(await client.waitForDiagnostics(pathToUri(file), { timeoutMs: 0 })).toEqual([]);
		expect(client.knownDiagnostics(file)).toEqual([]);
	});

	it("resolves with the last known diagnostics when the wait times out", async () => {
		const root = workspace();
		const file = join(root, "never-opened.foo");
		const client = await started([], root);
		expect(await client.waitForDiagnostics(pathToUri(file), { timeoutMs: 20 })).toEqual([]);
	});

	it("pulls diagnostics when the server advertises diagnosticProvider", async () => {
		const root = workspace();
		const file = join(root, "a.foo");
		writeFileSync(file, "ERROR: pulled\n");
		const client = await started(["--pull"], root);
		expect(client.supportsPullDiagnostics).toBe(true);
		client.openDocument(file, "plaintext", "ERROR: pulled\n");
		const diagnostics = await client.diagnosticsFor(file, { timeoutMs: 5_000 });
		expect(diagnostics.map((d) => d.message)).toEqual(["pulled"]);
		expect(client.knownDiagnostics(file).map((d) => d.code)).toEqual(["MOCK1"]);
	});

	it("round-trips hover", async () => {
		const root = workspace();
		const file = join(root, "a.foo");
		const client = await started([], root);
		client.openDocument(file, "plaintext", "body\n");
		expect(formatHover(await client.hover(file, 3, 7))).toBe("mock hover 3:7 in a.foo");
	});

	it("reads definitions as Location[] and as LocationLink[]", async () => {
		const root = workspace();
		const file = join(root, "a.foo");
		const locations = await started([], root);
		expect(formatDefinition(await locations.definition(file, 0, 0))).toEqual([`${file}:5:3`]);
		const links = await started(["--location-link"], root);
		expect(formatDefinition(await links.definition(file, 0, 0))).toEqual([`${file}:5:3`]);
	});

	it("answers workspace/configuration during initialize, so the handshake does not deadlock", async () => {
		const client = await started(["--config-request"]);
		const { answer } = await client.request<{ answer: unknown }>("mock/configuration");
		// One result per requested item, as the spec demands.
		expect(answer).toEqual([{}, {}]);
	});

	it("answers registerCapability with null and unknown requests with MethodNotFound", async () => {
		const client = await started(["--probe"]);
		const { answers } = await client.request<{ answers: string[] }>("mock/probe", undefined, { timeoutMs: 5_000 });
		expect(answers).toEqual(["client/registerCapability:null", "mock/unsupported:-32601"]);
	});

	it("reads messages a server writes one byte at a time", async () => {
		const root = workspace();
		const file = join(root, "a.foo");
		const client = await started(["--split-writes"], root);
		client.openDocument(file, "plaintext", "ERROR: split\n");
		const diagnostics = await client.waitForDiagnostics(pathToUri(file), { timeoutMs: 5_000 });
		expect(diagnostics.map((d) => d.message)).toEqual(["split"]);
	});

	it("rejects a pending request when the server exits mid-request", async () => {
		const client = await started();
		await expect(client.request("mock/crash", undefined, { timeoutMs: 5_000 })).rejects.toThrow(/exited with code 3/);
		await expect(client.request("textDocument/hover")).rejects.toThrow(/exited with code 3/);
	});

	it("rejects a request that times out and lets later requests through", async () => {
		const client = await started();
		await expect(client.request("mock/never", undefined, { timeoutMs: 30 })).rejects.toThrow(/timed out after 30ms/);
		expect(await client.request("mock/configuration")).toEqual({ answer: null });
	});

	it("rejects a request when its signal aborts", async () => {
		const client = await started();
		const controller = new AbortController();
		const pending = client.request("mock/never", undefined, { timeoutMs: 5_000, signal: controller.signal });
		controller.abort();
		await expect(pending).rejects.toThrow(/aborted/);
	});

	it("shuts down cleanly with exit code 0", async () => {
		const client = await started();
		await client.stop();
		expect(client.exitInfo).toEqual({ code: 0, signal: null });
		// Stopping twice is harmless, and a stopped client refuses new requests.
		await client.stop();
		await expect(client.request("textDocument/hover")).rejects.toThrow(/mock/);
	});

	it("kills a server that ignores the exit notification", async () => {
		const client = await started(["--ignore-exit"]);
		const startedAt = Date.now();
		await client.stop();
		expect(client.exitInfo?.signal).toBe("SIGKILL");
		expect(Date.now() - startedAt).toBeLessThan(10_000);
	});

	it("fails to start when the command does not exist", async () => {
		const client = new LspClient({
			config: { id: "missing", command: join(workspace(), "no-such-server"), extensions: [".foo"] },
			root: workspace(),
			initializeTimeoutMs: 5_000,
		});
		clients.push(client);
		await expect(client.start()).rejects.toThrow();
	});
});

describe("LspManager", () => {
	const managers: LspManager[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		while (managers.length > 0) await managers.pop()?.stopAll();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function managerWith(flags: string[] = []): { manager: LspManager; root: string } {
		const root = mkdtempSync(join(tmpdir(), "pi-lsp-"));
		dirs.push(root);
		const manager = new LspManager({
			servers: [mockConfig(flags)],
			root,
			initializeTimeoutMs: 5_000,
			diagnosticsTimeoutMs: 5_000,
		});
		managers.push(manager);
		return { manager, root };
	}

	it("starts a server once for several files and reports their diagnostics", async () => {
		const { manager, root } = managerWith();
		const first = join(root, "a.foo");
		const second = join(root, "b.foo");
		writeFileSync(first, "ERROR: one\n");
		writeFileSync(second, "WARN: two\n");
		const result = await manager.diagnosticsForPaths([first, second, first]);
		expect(result.skipped).toEqual([]);
		expect(result.files.map((file) => file.path)).toEqual([first, second]);
		expect(formatDiagnostics(result.files)).toBe(`${first}:1:1 [error] MOCK1 one\n${second}:1:1 [warning] MOCK2 two`);
	});

	it("picks up a file's new contents on the next call", async () => {
		const { manager, root } = managerWith();
		const file = join(root, "a.foo");
		writeFileSync(file, "ERROR: before\n");
		expect((await manager.diagnosticsForPaths([file])).files[0].diagnostics[0].message).toBe("before");
		writeFileSync(file, "clean\n");
		expect((await manager.diagnosticsForPaths([file])).files[0].diagnostics).toEqual([]);
	});

	it("skips files no configured server handles", async () => {
		const { manager, root } = managerWith();
		const other = join(root, "a.bar");
		writeFileSync(other, "ERROR: ignored\n");
		expect(manager.serverFor(other)).toBeUndefined();
		expect(await manager.diagnosticsForPaths([other])).toEqual({ files: [], skipped: [other] });
	});

	it("skips a file whose server cannot start, and remembers why", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-lsp-"));
		dirs.push(root);
		const manager = new LspManager({
			servers: [{ id: "missing", command: join(root, "no-such-server"), extensions: [".foo"] }],
			root,
			initializeTimeoutMs: 5_000,
		});
		managers.push(manager);
		const file = join(root, "a.foo");
		writeFileSync(file, "ERROR: unreachable\n");
		expect(await manager.diagnosticsForPaths([file])).toEqual({ files: [], skipped: [file] });
		expect(manager.startFailures.get("missing")).toMatch(/no-such-server|ENOENT|exited/);
		// The failed start is not retried per file.
		expect(await manager.diagnosticsForPaths([file])).toEqual({ files: [], skipped: [file] });
	});

	it("skips a file that is not on disk", async () => {
		const { manager, root } = managerWith();
		const missing = join(root, "gone.foo");
		expect(await manager.diagnosticsForPaths([missing])).toEqual({ files: [], skipped: [missing] });
	});

	it("serves hover and definition for a file on disk", async () => {
		const { manager, root } = managerWith(["--location-link"]);
		const file = join(root, "a.foo");
		writeFileSync(file, "body\n");
		expect(await manager.hover(file, 1, 2)).toBe("mock hover 1:2 in a.foo");
		expect(await manager.definition(file, 1, 2)).toEqual([`${file}:5:3`]);
	});

	it("returns nothing for hover and definition on a file with no server", async () => {
		const { manager, root } = managerWith();
		const other = join(root, "a.bar");
		writeFileSync(other, "body\n");
		expect(await manager.hover(other, 0, 0)).toBe("");
		expect(await manager.definition(other, 0, 0)).toEqual([]);
	});

	it("stops every server it started", async () => {
		const { manager, root } = managerWith();
		const file = join(root, "a.foo");
		writeFileSync(file, "clean\n");
		await manager.diagnosticsForPaths([file]);
		await manager.stopAll();
		// A later call starts a fresh server rather than using the stopped one.
		expect((await manager.diagnosticsForPaths([file])).files.map((entry) => entry.path)).toEqual([file]);
	});
});
