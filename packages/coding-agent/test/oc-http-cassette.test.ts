import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CassetteMismatchError,
	canonicalUrl,
	cassettePath,
	createCassetteFetch,
	createHttpCassetteExtension,
	DEFAULT_RECORDINGS_DIR,
	defaultRequestMatcher,
	hasCassetteSync,
	installCassetteFetch,
	REDACTED,
	readCassette,
	redactBodyText,
	redactHeaders,
	redactRequestSnapshot,
	redactResponseSnapshot,
	redactUrl,
	removeCassetteSync,
	snapshotRequest,
	UnsafeCassetteError,
	writeCassette,
} from "../src/extensions/http-cassette/index.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";

const tempDirs: string[] = [];
const harnesses: Harness[] = [];
const servers: Server[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-http-cassette-"));
	tempDirs.push(dir);
	return dir;
}

interface TestServer {
	url: string;
	server: Server;
	close: () => Promise<void>;
}

async function startTestServer(
	handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
): Promise<TestServer> {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}`,
		server,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				const index = servers.indexOf(server);
				if (index >= 0) servers.splice(index, 1);
			}),
	};
}

describe("redaction", () => {
	it("redacts sensitive headers case-insensitively to [REDACTED] and allowlists safe headers", () => {
		const headers = redactHeaders(
			{
				Authorization: "Bearer sk-live-abcdefghijklmnopqrstuvwxyz",
				"X-Api-Key": "secret-key",
				"Set-Cookie": "session=abc",
				"Content-Type": "application/json",
				"X-Custom-Trace": "123",
			},
			["content-type", "authorization", "x-api-key", "set-cookie", "x-custom-trace"],
		);
		expect(headers).toEqual({
			authorization: REDACTED,
			"content-type": "application/json",
			"set-cookie": REDACTED,
			"x-api-key": REDACTED,
			"x-custom-trace": "123",
		});
	});

	it("redacts query parameters case-insensitively and strips userinfo", () => {
		const url = redactUrl("https://user:pass@api.example.com/v1?api_key=abc&Token=xyz&keep=1&X-Amz-Signature=sig");
		const parsed = new URL(url);
		expect(decodeURIComponent(parsed.username)).toBe(REDACTED);
		expect(decodeURIComponent(parsed.password)).toBe(REDACTED);
		expect(parsed.searchParams.get("api_key")).toBe(REDACTED);
		expect(parsed.searchParams.get("Token")).toBe(REDACTED);
		expect(parsed.searchParams.get("X-Amz-Signature")).toBe(REDACTED);
		expect(parsed.searchParams.get("keep")).toBe("1");
	});

	it("redacts nested JSON body fields and arrays", () => {
		const body = JSON.stringify({
			password: "p@ss",
			nested: { api_key: "k1", items: [{ access_token: "t1", keep: 42 }] },
			client_secret: "cs",
			private_key: "pk",
			apiKey: "camel",
			secret: "s",
			safe: "value",
		});
		const result = redactRequestSnapshot({ method: "POST", url: "https://example.com", headers: {}, body });
		const parsed = JSON.parse(result.body);
		expect(parsed.password).toBe(REDACTED);
		expect(parsed.nested.api_key).toBe(REDACTED);
		expect(parsed.nested.items[0].access_token).toBe(REDACTED);
		expect(parsed.nested.items[0].keep).toBe(42);
		expect(parsed.client_secret).toBe(REDACTED);
		expect(parsed.private_key).toBe(REDACTED);
		expect(parsed.apiKey).toBe(REDACTED);
		expect(parsed.secret).toBe(REDACTED);
		expect(parsed.safe).toBe("value");
	});

	it("redacts every SSE data JSON payload while keeping event lines intact", () => {
		const sse = [
			'event: message_start\ndata: {"type":"message_start","token":"sk-live-aaaaaaaaaaaaaaaa"}\n\n',
			'event: content_block_delta\nid: 1\ndata: {"delta":{"text":"hello"}}  \n\n',
			": keep-alive\n",
			'data: {"password":"topsecret"}\n',
		].join("");
		const redacted = redactBodyText(sse);
		expect(redacted).toContain("event: message_start\n");
		expect(redacted).toContain("event: content_block_delta\nid: 1\n");
		expect(redacted).toContain('data: {"delta":{"text":"hello"}}  ');
		expect(redacted).toContain(": keep-alive\n");
		expect(redacted).not.toContain("sk-live-aaaa");
		expect(redacted).not.toContain("topsecret");
		expect(redacted).toContain(`"token":"${REDACTED}"`);
		expect(redacted).toContain(`"password":"${REDACTED}"`);
	});

	it("supports custom allow headers and additive redact headers/jsonFields/queryParameters", () => {
		const opts = {
			allowRequestHeaders: ["x-session", "x-extra-secret"],
			allowResponseHeaders: ["x-ratelimit-remaining"],
			headers: ["x-extra-secret", "x-session"],
			queryParameters: ["custom_key"],
			jsonFields: ["customSecret"],
		};
		const req = redactRequestSnapshot(
			{
				method: "post",
				url: "https://api.example.com/path?custom_key=abc&api_key=def&ok=1",
				headers: { "x-session": "s1", "x-extra-secret": "s2", "content-type": "application/json" },
				body: '{"customSecret":"cs","custom_secret":"cs2","api_key":"ak","ok":1}',
			},
			opts,
		);
		expect(req.method).toBe("POST");
		expect(req.headers).toEqual({
			"content-type": "application/json",
			"x-extra-secret": REDACTED,
			"x-session": REDACTED,
		});
		expect(req.url).toContain(`custom_key=${encodeURIComponent(REDACTED)}`);
		expect(req.url).toContain(`api_key=${encodeURIComponent(REDACTED)}`);
		expect(req.url).toContain("ok=1");
		expect(JSON.parse(req.body)).toEqual({
			customSecret: REDACTED,
			custom_secret: REDACTED,
			api_key: REDACTED,
			ok: 1,
		});

		const res = redactResponseSnapshot(
			{
				status: 200,
				statusText: "OK",
				headers: { "content-type": "application/json", "x-ratelimit-remaining": "9" },
				body: "{}",
			},
			opts,
		);
		expect(res.headers).toEqual({ "content-type": "application/json", "x-ratelimit-remaining": "9" });
	});

	it("applies url and body custom redact hooks exactly once", () => {
		const urlHook = vi.fn((url: string) => `${url}#custom`);
		const bodyHook = vi.fn((body: string) => `${body}\n<!-- redacted -->`);
		const req = redactRequestSnapshot(
			{ method: "GET", url: "https://example.com/?token=abc", headers: {}, body: '{"token":"abc"}' },
			{ url: urlHook, body: bodyHook },
		);
		expect(urlHook).toHaveBeenCalledTimes(1);
		expect(bodyHook).toHaveBeenCalledTimes(1);
		expect(req.url).toContain("#custom");
		expect(bodyHook).toHaveBeenCalledWith(JSON.stringify({ token: REDACTED }));
		expect(req.body.endsWith("\n<!-- redacted -->")).toBe(true);
	});

	it("redacts binary-free SSE inside response snapshots", () => {
		const res = redactResponseSnapshot({
			status: 200,
			statusText: "OK",
			headers: { "content-type": "text/event-stream" },
			body: 'data: {"access_token":"secret-token-123456"}\n\n',
		});
		expect(res.headers["content-type"]).toBe("text/event-stream");
		expect(res.body).not.toContain("secret-token");
	});
});

describe("matching and snapshotting", () => {
	it("canonicalUrl sorts query parameters order-insensitively and strips fragments", () => {
		expect(canonicalUrl("https://EXAMPLE.com:443/a?b=2&a=1#frag")).toBe("https://example.com/a?a=1&b=2");
		expect(canonicalUrl("not a url")).toBe("not a url");
	});

	it("defaultRequestMatcher ignores header casing, volatile headers, and JSON key order", () => {
		const a = {
			method: "post",
			url: "https://example.com/v1?b=2&a=1",
			headers: {
				"Content-Type": "application/json",
				"X-Request-Id": "r1",
				Traceparent: "t1",
				Authorization: "Bearer x",
			},
			body: '{"model":"m","messages":[{"role":"user","content":"hi"}]}',
		};
		const b = {
			method: "POST",
			url: "https://example.com/v1?a=1&b=2",
			headers: {
				"content-type": "application/json",
				"x-request-id": "r2",
				traceparent: "t2",
				authorization: REDACTED,
			},
			body: '{"messages":[{"content":"hi","role":"user"}],"model":"m"}',
		};
		expect(defaultRequestMatcher(a, b)).toBe(true);
		expect(defaultRequestMatcher(a, b, { matchHeaders: true })).toBe(true);
	});

	it("defaultRequestMatcher rejects different URL paths or bodies", () => {
		const base = { method: "POST", url: "https://example.com/v1/messages", headers: {}, body: '{"a":1}' };
		expect(defaultRequestMatcher(base, { ...base, url: "https://example.com/v1/other" })).toBe(false);
		expect(defaultRequestMatcher(base, { ...base, body: '{"a":2}' })).toBe(false);
	});

	it("snapshotRequest clones a Request without consuming its body", async () => {
		const original = new Request("https://example.com/v1", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer abc" },
			body: '{"hello":"world"}',
		});
		const snap = await snapshotRequest(original);
		expect(snap.method).toBe("POST");
		expect(snap.headers["content-type"]).toBe("application/json");
		expect(snap.body).toBe('{"hello":"world"}');
		expect(original.bodyUsed).toBe(false);
		expect(await original.text()).toBe('{"hello":"world"}');
	});

	it("snapshotRequest encodes binary request bodies as base64", async () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		const snap = await snapshotRequest("https://example.com/upload", {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: bytes,
		});
		expect(snap.bodyEncoding).toBe("base64");
		expect(Buffer.compare(Buffer.from(snap.body, "base64"), Buffer.from(bytes))).toBe(0);
	});
});

describe("cassette store and path safety", () => {
	it("rejects path traversal and unsafe cassette names", () => {
		const dir = makeTempDir();
		for (const bad of ["../../evil", "..foo", ".hidden", "/abs", "a/../../b", "a\\b", "", "sub/.dot"]) {
			expect(() => cassettePath(bad, dir)).toThrow(/Invalid cassette name/);
			expect(() => createCassetteFetch({ cassetteName: bad, directory: dir, mode: "record" })).toThrow();
		}
		const ok = cassettePath("sub/valid-name_1.json", dir);
		expect(ok.endsWith(join("sub", "valid-name_1.json"))).toBe(true);
	});

	it("refuses to write cassettes that still contain recognizable secrets", async () => {
		const dir = makeTempDir();
		const filePath = cassettePath("unsafe", dir);
		await expect(
			writeCassette(filePath, {
				version: 1,
				interactions: [
					{
						transport: "http",
						request: { method: "GET", url: "https://example.com", headers: {}, body: "" },
						response: {
							status: 200,
							statusText: "OK",
							headers: {},
							body: "token sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX",
						},
					},
				],
			}),
		).rejects.toBeInstanceOf(UnsafeCassetteError);
		expect(existsSync(filePath)).toBe(false);
	});
});

describe("fetch wrapper modes and network replay", () => {
	it("defaults to passthrough (no-op, writes no cassette file)", async () => {
		const dir = makeTempDir();
		const underlying = vi.fn(async () => new Response("passthrough-ok", { status: 201 }));
		const fetcher = createCassetteFetch({ directory: dir, fetch: underlying });
		const res = await fetcher("https://api.example.com/test");
		expect(res.status).toBe(201);
		expect(await res.text()).toBe("passthrough-ok");
		expect(underlying).toHaveBeenCalledTimes(1);
		expect(readdirSync(dir)).toHaveLength(0);
		expect(hasCassetteSync("default", { directory: dir })).toBe(false);
		expect(DEFAULT_RECORDINGS_DIR.length).toBeGreaterThan(0);
	});

	it("records against a loopback HTTP server and replays byte-identically after closing it", async () => {
		const dir = makeTempDir();
		const secret = "sk-ant-api03-SUPERSECRET987654";
		const binaryBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
		const sseEvent1 = `event: chunk\ndata: {"text":"héllo 🎉","token":"${secret}"}\n\n`;
		const sseEvent2 = 'event: done\ndata: {"finish":true}\n\n';
		const sseBuffer = Buffer.from(`${sseEvent1}${sseEvent2}`, "utf8");
		// Find byte offset inside the 4-byte emoji 🎉 so multi-byte UTF-8 is split across TCP writes.
		const emojiStart = sseBuffer.indexOf(Buffer.from("🎉", "utf8"));
		const splits = [17, emojiStart + 1, emojiStart + 3, sseBuffer.length];

		const server = await startTestServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
			req.on("end", () => {
				const body = Buffer.concat(chunks).toString("utf8");
				if (req.url?.startsWith("/sse")) {
					res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "session=secret-cookie" });
					let offset = 0;
					for (const end of splits) {
						res.write(sseBuffer.subarray(offset, end));
						offset = end;
					}
					res.end();
					return;
				}
				if (req.url?.startsWith("/binary")) {
					res.writeHead(200, { "content-type": "application/octet-stream" });
					res.end(binaryBytes);
					return;
				}
				res.writeHead(200, { "content-type": "application/json; charset=utf-8", "x-extra": "dropped" });
				res.end(JSON.stringify({ echo: body, ok: true, token: "server-response-token" }));
			});
		});

		const recordFetch = createCassetteFetch({
			cassetteName: "roundtrip",
			directory: dir,
			mode: "record",
			redact: {
				allowRequestHeaders: ["authorization"],
				allowResponseHeaders: ["x-extra"],
			},
		} as Parameters<typeof createCassetteFetch>[0]);

		const postRes = await recordFetch(`${server.url}/echo?api_key=${secret}`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
			body: JSON.stringify({ password: secret, prompt: "hi" }),
		});
		expect(postRes.status).toBe(200);
		const postBody = await postRes.text();
		// Live caller receives UNREDACTED upstream response text.
		expect(JSON.parse(postBody).ok).toBe(true);

		const binRes = await recordFetch(`${server.url}/binary`);
		const binBytes = Buffer.from(await binRes.arrayBuffer());
		expect(Buffer.compare(binBytes, binaryBytes)).toBe(0);

		const sseRes = await recordFetch(`${server.url}/sse`, { headers: { accept: "text/event-stream" } });
		expect(sseRes.headers.get("content-type")).toBe("text/event-stream");
		expect(await sseRes.text()).toContain("héllo 🎉");

		// Close the server so network is impossible during replay.
		await server.close();
		expect(server.server.listening).toBe(false);

		// Raw cassette file must not contain the secret anywhere.
		const filePath = cassettePath("roundtrip", dir);
		const rawFile = readFileSync(filePath, "utf8");
		expect(rawFile).not.toContain("SUPERSECRET987654");
		expect(rawFile).not.toContain("secret-cookie");
		expect(rawFile).not.toContain("server-response-token");
		const onDisk = await readCassette(filePath);
		expect(onDisk.version).toBe(1);
		expect(onDisk.interactions).toHaveLength(3);
		expect(onDisk.interactions[0].request.headers.authorization).toBe(REDACTED);

		const neverFetch = vi.fn(async () => {
			throw new Error("network must never be called during replay");
		});
		const replayFetch = createCassetteFetch({
			cassetteName: "roundtrip",
			directory: dir,
			mode: "replay",
			fetch: neverFetch,
			redact: {
				allowRequestHeaders: ["authorization"],
				allowResponseHeaders: ["x-extra"],
			},
		});

		// Replay out of recording order ("any" policy) and match both.
		const replayBin = await replayFetch(`${server.url}/binary`);
		expect(replayBin.status).toBe(200);
		expect(Buffer.compare(Buffer.from(await replayBin.arrayBuffer()), binaryBytes)).toBe(0);

		const replayPost = await replayFetch(`${server.url}/echo?api_key=different-client-value`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer another" },
			body: JSON.stringify({ prompt: "hi", password: "other" }),
		});
		expect(replayPost.status).toBe(200);
		const replayedPostText = await replayPost.text();
		expect(replayedPostText).toContain("[REDACTED]");
		expect(replayPost.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(replayPost.headers.get("x-extra")).toBe("dropped");
		expect(replayPost.headers.get("set-cookie")).toBeNull();

		const replaySse = await replayFetch(`${server.url}/sse`, { headers: { accept: "text/event-stream" } });
		const replayedSse = await replaySse.text();
		expect(replayedSse).toContain("event: chunk\n");
		expect(replayedSse).toContain("héllo 🎉");
		expect(replayedSse).not.toContain("SUPERSECRET987654");
		expect(neverFetch).toHaveBeenCalledTimes(0);
	});

	it("persists 3 interactions, reopens fresh replay instances, throws CassetteMismatchError without network", async () => {
		const dir = makeTempDir();
		let count = 0;
		const server = await startTestServer((_req, res) => {
			count += 1;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ index: count }));
		});

		const recordFetch = createCassetteFetch({
			cassetteName: "persist",
			directory: dir,
			mode: "record",
		});
		for (let i = 0; i < 3; i++) {
			const res = await recordFetch(`${server.url}/step/${i}`, { method: "GET" });
			await res.json();
			// File is valid JSON after every completed interaction (crash safety).
			const parsed = JSON.parse(readFileSync(cassettePath("persist", dir), "utf8"));
			expect(parsed.interactions).toHaveLength(i + 1);
		}

		// Concurrent unrecorded requests append atomically without corrupting the file.
		await Promise.all([
			recordFetch(`${server.url}/concurrent/1`),
			recordFetch(`${server.url}/concurrent/2`),
			recordFetch(`${server.url}/concurrent/3`),
		]);
		const afterConcurrent = await readCassette(cassettePath("persist", dir));
		expect(afterConcurrent.interactions).toHaveLength(6);

		await server.close();
		expect(count).toBe(6);

		const mockNet = vi.fn(globalThis.fetch);
		const freshReplay = createCassetteFetch({
			cassetteName: "persist",
			directory: dir,
			mode: "replay",
			fetch: mockNet,
		});
		for (let i = 0; i < 3; i++) {
			const res = await freshReplay(`${server.url}/step/${i}`);
			expect(await res.json()).toEqual({ index: i + 1 });
		}

		// 4th unmatched request throws with both incoming and recorded URLs in message, 0 network calls.
		const err = await freshReplay(`${server.url}/does-not-exist`).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CassetteMismatchError);
		expect((err as Error).message).toContain(`${server.url}/does-not-exist`);
		expect((err as Error).message).toContain(`${server.url}/concurrent/1`);
		expect(mockNet).not.toHaveBeenCalled();
	});

	it("strict replay policy enforces recording order while any policy allows out-of-order replay", async () => {
		const dir = makeTempDir();
		const mockNet = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
			const url = String(input);
			return new Response(JSON.stringify({ url }), { status: 200, headers: { "content-type": "application/json" } });
		});
		const recordFetch = createCassetteFetch({
			cassetteName: "order",
			directory: dir,
			mode: "record",
			fetch: mockNet,
		});
		await (await recordFetch("https://example.com/first")).text();
		await (await recordFetch("https://example.com/second")).text();
		expect(mockNet).toHaveBeenCalledTimes(2);

		const strictReplay = createCassetteFetch({
			cassetteName: "order",
			directory: dir,
			mode: "replay",
			replayMatch: "strict",
		});
		await expect(strictReplay("https://example.com/second")).rejects.toBeInstanceOf(CassetteMismatchError);
		const first = await strictReplay("https://example.com/first");
		expect(await first.text()).toContain("/first");

		const anyReplay = createCassetteFetch({
			cassetteName: "order",
			directory: dir,
			mode: "replay",
			replayMatch: "any",
		});
		const second = await anyReplay("https://example.com/second");
		expect(await second.text()).toContain("/second");
		expect(mockNet).toHaveBeenCalledTimes(2);
	});

	it("auto mode replays when a cassette exists and records when it does not (CI unset)", async () => {
		const dir = makeTempDir();
		const prevCi = process.env.CI;
		delete process.env.CI;
		try {
			const underlying = vi.fn(
				async () =>
					new Response('{"mode":"recorded"}', { status: 200, headers: { "content-type": "application/json" } }),
			);
			const autoRecord = createCassetteFetch({
				cassetteName: "auto",
				directory: dir,
				mode: "auto",
				fetch: underlying,
			});
			expect(await (await autoRecord("https://example.com/data")).text()).toBe('{"mode":"recorded"}');
			expect(underlying).toHaveBeenCalledTimes(1);

			const neverNet = vi.fn(async () => {
				throw new Error("network not allowed");
			});
			const autoReplay = createCassetteFetch({
				cassetteName: "auto",
				directory: dir,
				mode: "auto",
				fetch: neverNet,
			});
			expect(await (await autoReplay("https://example.com/data")).text()).toBe('{"mode":"recorded"}');
			expect(neverNet).not.toHaveBeenCalled();
		} finally {
			if (prevCi !== undefined) process.env.CI = prevCi;
		}
	});
});

describe("Pi extension integration", () => {
	it("registers opt-in flags with undefined default and does not touch global fetch or append entries by default", async () => {
		const originalFetch = globalThis.fetch;
		const harness = await createHarness({
			extensionFactories: [{ factory: createHttpCassetteExtension() }],
		});
		harnesses.push(harness);
		const runner = harness.session.extensionRunner;
		expect(runner.getFlags().get("http-cassette-mode")?.type).toBe("string");
		expect(runner.getFlags().get("http-cassette-dir")?.type).toBe("string");
		expect(runner.getFlagValues().get("http-cassette-mode")).toBeUndefined();
		expect(runner.getFlagValues().get("http-cassette-dir")).toBeUndefined();

		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		expect(globalThis.fetch).toBe(originalFetch);
		const entries = harness.sessionManager.getEntries();
		expect(entries.some((e) => e.type === "custom" && e.customType === "http-cassette")).toBe(false);
	});

	it("appends a custom session entry and notifies /cassette-status when a mode flag is set", async () => {
		const dir = makeTempDir();
		const server = await startTestServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
		const rec = createCassetteFetch({ cassetteName: "ext-case", directory: dir, mode: "record" });
		await (await rec(`${server.url}/ping`)).text();
		await server.close();

		const notifications: string[] = [];
		const harness = await createHarness({
			extensionFactories: [{ factory: createHttpCassetteExtension() }],
		});
		harnesses.push(harness);
		const runner = harness.session.extensionRunner;
		expect(runner.getFlagValues().get("http-cassette-mode")).toBeUndefined();
		runner.setFlagValue("http-cassette-mode", "replay");
		runner.setFlagValue("http-cassette-dir", dir);
		runner.setFlagValue("http-cassette-name", "ext-case");

		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				notify: (msg) => notifications.push(msg),
			}),
		});
		// Record mode was not set with installGlobal, so global fetch stays untouched.
		expect(globalThis.fetch).not.toBe(rec);

		const custom = harness.sessionManager
			.getEntries()
			.find((e) => e.type === "custom" && e.customType === "http-cassette") as
			| { type: "custom"; data?: { mode?: string; interactionCount?: number; directory?: string } }
			| undefined;
		expect(custom).toBeDefined();
		expect(custom?.data?.mode).toBe("replay");
		expect(custom?.data?.interactionCount).toBe(1);
		expect(custom?.data?.directory).toBe(dir);

		const command = runner.getRegisteredCommands().find((c) => c.name === "cassette-status");
		expect(command).toBeDefined();
		await command?.handler("", runner.createCommandContext());
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toContain("mode=replay");
		expect(notifications[0]).toContain("1 recorded interaction(s)");
	});

	it("round-trips binary responses without Content-Type byte-identically", async () => {
		const dir = makeTempDir();
		const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
		const mockNet = vi.fn(async () => {
			const res = new Response(binary, { status: 200 });
			res.headers.delete("content-type");
			return res;
		});
		const rec = createCassetteFetch({ cassetteName: "raw-bin", directory: dir, mode: "record", fetch: mockNet });
		const live = await rec("https://example.com/raw");
		expect(Buffer.compare(Buffer.from(await live.arrayBuffer()), binary)).toBe(0);

		const replay = createCassetteFetch({ cassetteName: "raw-bin", directory: dir, mode: "replay", fetch: mockNet });
		const replayed = await replay("https://example.com/raw");
		expect(Buffer.compare(Buffer.from(await replayed.arrayBuffer()), binary)).toBe(0);
		expect(mockNet).toHaveBeenCalledTimes(1);
	});

	it("simulates recorded response delay during replay when simulateDelay is true", async () => {
		const dir = makeTempDir();
		const server = await startTestServer((_req, res) => {
			setTimeout(() => {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("slow");
			}, 40);
		});
		const rec = createCassetteFetch({ cassetteName: "delay", directory: dir, mode: "record" });
		await (await rec(`${server.url}/slow`)).text();
		await server.close();

		const replay = createCassetteFetch({
			cassetteName: "delay",
			directory: dir,
			mode: "replay",
			simulateDelay: true,
		});
		const start = performance.now();
		expect(await (await replay(`${server.url}/slow`)).text()).toBe("slow");
		expect(performance.now() - start).toBeGreaterThanOrEqual(30);
	});

	it("handles hasCassetteSync and removeCassetteSync", async () => {
		const dir = makeTempDir();
		expect(hasCassetteSync("tmp", { directory: dir })).toBe(false);
		await writeCassette(cassettePath("tmp", dir), { version: 1, interactions: [] });
		expect(hasCassetteSync("tmp", { directory: dir })).toBe(true);
		removeCassetteSync("tmp", { directory: dir });
		expect(hasCassetteSync("tmp", { directory: dir })).toBe(false);
	});

	it("installs and restores global fetch via flags during session lifecycle", async () => {
		const originalFetch = globalThis.fetch;
		const dir = makeTempDir();
		const mockFetch = vi.fn(async () => new Response("from-mock", { status: 200 }));
		const harness = await createHarness({
			extensionFactories: [{ factory: createHttpCassetteExtension({ fetch: mockFetch }) }],
		});
		harnesses.push(harness);
		const runner = harness.session.extensionRunner;
		runner.setFlagValue("http-cassette-mode", "record");
		runner.setFlagValue("http-cassette-dir", dir);
		runner.setFlagValue("http-cassette-name", "global-test");
		runner.setFlagValue("http-cassette-install-global", true);
		try {
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });
			expect(globalThis.fetch).not.toBe(originalFetch);
			expect(await (await globalThis.fetch("https://example.com/recorded")).text()).toBe("from-mock");
		} finally {
			await runner.emit({ type: "session_shutdown", reason: "quit" });
		}
		expect(globalThis.fetch).toBe(originalFetch);
	});

	it("installCassetteFetch swaps globalThis.fetch and restores it on demand", async () => {
		const original = globalThis.fetch;
		const dir = makeTempDir();
		const underlying = vi.fn(async () => new Response("wrapped", { status: 200 }));
		const { restore } = installCassetteFetch({ directory: dir, fetch: underlying, target: globalThis });
		expect(globalThis.fetch).not.toBe(original);
		expect(await (await globalThis.fetch("https://example.com")).text()).toBe("wrapped");
		restore();
		expect(globalThis.fetch).toBe(original);
	});
});
