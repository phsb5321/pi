import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "../src/core/extensions/types.ts";
import type { WebFetchDetails } from "../src/extensions/webfetch/index.ts";
import createDefaultWebFetchExtension, {
	assertSafeUrlShape,
	createWebFetchExtension,
	htmlToMarkdown,
	isPrivateOrReservedIp,
	validateWebFetchUrl,
	type WebFetchFormat,
} from "../src/extensions/webfetch/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const PUBLIC_IP = "93.184.216.34";

interface RegisteredToolCapture {
	definition?: ToolDefinition;
}

function setupExtension(options: Parameters<typeof createWebFetchExtension>[0] = {}) {
	const capture: RegisteredToolCapture = {};
	const factory = createWebFetchExtension(options);
	factory({
		registerTool: (definition: ToolDefinition) => {
			capture.definition = definition;
		},
	} as unknown as ExtensionAPI);
	return capture.definition!;
}

function publicLookup(address: string = PUBLIC_IP) {
	return vi.fn(async (_hostname: string) => [address]);
}

function htmlResponse(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("\n");
}

async function runTool(
	definition: ToolDefinition,
	params: { url: string; format?: WebFetchFormat; timeout?: number },
	signal?: AbortSignal,
) {
	return (await definition.execute(
		"test-call-1",
		params as never,
		signal,
		undefined,
		{} as never,
	)) as AgentToolResult<WebFetchDetails>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

describe("webfetch tool registration", () => {
	it("registers webfetch with defaultActive: false and expected schema", () => {
		const tool = setupExtension();
		expect(tool.name).toBe("webfetch");
		expect(tool.defaultActive).toBe(false);
		const schema = tool.parameters as { properties?: Record<string, unknown>; required?: string[] };
		expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["format", "timeout", "url"]);
		expect(schema.required).toEqual(["url"]);
	});

	it("does not activate webfetch by default in a session harness", async () => {
		const harness = await createHarness({
			extensionFactories: [{ factory: createDefaultWebFetchExtension }],
		});
		harnesses.push(harness);
		const registered = harness.session.extensionRunner.getAllRegisteredTools();
		expect(registered.some((t) => t.definition.name === "webfetch")).toBe(true);
		expect(harness.session.getActiveToolNames()).not.toContain("webfetch");
	});
});

describe("SSRF scheme and IP validation", () => {
	it.each(["file:///etc/passwd", "data:text/plain,hello", "ftp://example.com/file", "javascript:alert(1)"])(
		"rejects non-http(s) scheme %s without calling fetch",
		async (url) => {
			const fakeFetch = vi.fn(async () => htmlResponse("ok"));
			const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
			const result = await runTool(tool, { url });
			expect(result.isError).toBe(true);
			expect(textOf(result)).toMatch(/scheme|URL/i);
			expect(fakeFetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		"http://localhost/admin",
		"http://sub.localhost/admin",
		"http://127.0.0.1/",
		"http://127.1/",
		"http://10.0.0.5/",
		"http://172.16.0.1/",
		"http://192.168.1.1/",
		"http://169.254.169.254/latest/meta-data/",
		"http://0.0.0.0/",
		"http://[::1]/",
		"http://[fc00::1]/",
		"http://[fd12::1]/",
		"http://[fe80::1]/",
		"http://[::ffff:127.0.0.1]/",
	])("blocks private/loopback/metadata URL %s on initial hostname", async (url) => {
		const fakeFetch = vi.fn(async () => htmlResponse("ok"));
		const lookup = publicLookup();
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup });
		const result = await runTool(tool, { url });
		expect(result.isError).toBe(true);
		expect(fakeFetch).not.toHaveBeenCalled();
		expect(lookup).not.toHaveBeenCalled();
	});

	it("blocks hostnames resolving to private or metadata IPs via DNS lookup", async () => {
		for (const resolved of [
			"127.0.0.1",
			"10.1.2.3",
			"172.20.0.9",
			"192.168.0.2",
			"169.254.169.254",
			"::1",
			"fc00::5",
		]) {
			const fakeFetch = vi.fn(async () => htmlResponse("ok"));
			const tool = setupExtension({
				fetch: fakeFetch as unknown as typeof fetch,
				lookup: vi.fn(async () => [resolved]),
			});
			const result = await runTool(tool, { url: "http://internal.example.com/" });
			expect(result.isError, `expected ${resolved} to be blocked`).toBe(true);
			expect(textOf(result)).toContain("non-public");
			expect(fakeFetch).not.toHaveBeenCalled();
		}
	});

	it("blocks if any A/AAAA record among multiple public answers is private", async () => {
		const lookup = vi.fn(async () => [PUBLIC_IP, "192.168.1.50"]);
		await expect(validateWebFetchUrl("https://rebind.example.com", lookup)).rejects.toThrow(/192\.168\.1\.50/);
	});

	it("passes public IPs and isPrivateOrReservedIp classification checks", () => {
		expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
		expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
		expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
		expect(() => assertSafeUrlShape("https://example.com/path")).not.toThrow();
	});
});

describe("redirects and SSRF on redirect targets", () => {
	it("follows relative and absolute redirects (up to 5 hops) and reports final URL", async () => {
		const urls: string[] = [];
		const fakeFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			urls.push(url);
			if (url.endsWith("/start")) {
				return new Response(null, { status: 302, headers: { location: "/step" } });
			}
			if (url.endsWith("/step")) {
				return new Response(null, { status: 307, headers: { location: "https://cdn.example.com/final" } });
			}
			return htmlResponse("<h1>Landed</h1>");
		});
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const result = await runTool(tool, { url: "https://example.com/start" });
		expect(result.isError).toBeUndefined();
		expect(textOf(result)).toContain("# Landed");
		expect(urls).toEqual(["https://example.com/start", "https://example.com/step", "https://cdn.example.com/final"]);
		expect(result.details?.finalUrl).toBe("https://cdn.example.com/final");
		expect(result.details?.redirects).toBe(2);
	});

	it("blocks a redirect pointing to metadata IP 169.254.169.254 without fetching it", async () => {
		const fakeFetch = vi.fn(
			async () =>
				new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
		);
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const result = await runTool(tool, { url: "https://example.com/redirect" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("redirect blocked");
		expect(fakeFetch).toHaveBeenCalledTimes(1);
	});

	it("blocks a redirect pointing to a hostname resolving to a private IP", async () => {
		const fakeFetch = vi.fn(
			async () =>
				new Response(null, { status: 301, headers: { location: "https://evil-redirect.example.net/internal" } }),
		);
		const lookup = vi.fn(async (host: string) =>
			host === "evil-redirect.example.net" ? ["10.10.0.4"] : [PUBLIC_IP],
		);
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup });
		const result = await runTool(tool, { url: "https://example.com/jump" });
		expect(result.isError).toBe(true);
		expect(fakeFetch).toHaveBeenCalledTimes(1);
	});

	it("blocks redirect to file:// scheme and stops after 5 redirects on loops", async () => {
		const fileFetch = vi.fn(
			async () => new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } }),
		);
		const fileTool = setupExtension({ fetch: fileFetch as unknown as typeof fetch, lookup: publicLookup() });
		expect((await runTool(fileTool, { url: "https://example.com" })).isError).toBe(true);
		expect(fileFetch).toHaveBeenCalledTimes(1);

		const loopFetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "/loop" } }));
		const loopTool = setupExtension({ fetch: loopFetch as unknown as typeof fetch, lookup: publicLookup() });
		const loopResult = await runTool(loopTool, { url: "https://example.com/loop" });
		expect(loopResult.isError).toBe(true);
		expect(textOf(loopResult)).toContain("too many redirects");
		expect(loopFetch).toHaveBeenCalledTimes(6);
	});
});

describe("HTML conversion and formats", () => {
	const richHtml = `<!DOCTYPE html>
<html><head><title>Doc</title><style>body { color: red; }</style>
<script>alert('evil')</script></head>
<body>
<!-- secret comment -->
<h1>Main Title</h1>
<p>Hello <strong>world</strong> &amp; friends. Visit <a href="/docs/page">our docs</a>.</p>
<ul><li>First item</li><li>Second item</li></ul>
<pre><code>const x = 1 &lt; 2;
console.log(x);</code></pre>
<noscript>Enable JavaScript</noscript>
</body></html>`;

	it("converts HTML to clean markdown by default, stripping script/style/noscript/comments", async () => {
		const fakeFetch = vi.fn(async () => htmlResponse(richHtml));
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const result = await runTool(tool, { url: "https://example.com/article" });
		const text = textOf(result);
		expect(text).toContain("# Main Title");
		expect(text).toContain("Hello **world** & friends.");
		expect(text).toContain("[our docs](https://example.com/docs/page)");
		expect(text).toContain("- First item");
		expect(text).toContain("```\nconst x = 1 < 2;\nconsole.log(x);\n```");
		expect(text).not.toContain("alert");
		expect(text).not.toContain("color: red");
		expect(text).not.toContain("secret comment");
		expect(text).not.toContain("Enable JavaScript");
	});

	it("converts HTML to plain text with format: text", async () => {
		const fakeFetch = vi.fn(async () => htmlResponse(richHtml));
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const result = await runTool(tool, { url: "https://example.com", format: "text" });
		const text = textOf(result);
		expect(text).toContain("Main Title");
		expect(text).toContain("Hello world & friends.");
		expect(text).not.toContain("[our docs](");
		expect(text).not.toContain("<p>");
		expect(text).not.toContain("alert");
	});

	it("returns raw HTML verbatim with format: html and passes custom User-Agent", async () => {
		const fakeFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			expect(headers.get("user-agent")).toBe("CustomBot/2.0");
			return htmlResponse(richHtml);
		});
		const tool = setupExtension({
			fetch: fakeFetch as unknown as typeof fetch,
			lookup: publicLookup(),
			userAgent: "CustomBot/2.0",
		});
		const result = await runTool(tool, { url: "https://example.com/raw", format: "html" });
		expect(textOf(result)).toBe(richHtml);
	});

	it("htmlToMarkdown helper converts headings, code, links and strips scripts directly", () => {
		const md = htmlToMarkdown(
			'<h2>Sub</h2><p><code>inline()</code></p><a href="https://a.b">Link</a><script>bad()</script>',
		);
		expect(md).toContain("## Sub");
		expect(md).toContain("`inline()`");
		expect(md).toContain("[Link](https://a.b)");
		expect(md).not.toContain("bad()");
	});
});

describe("bounds, timeouts, headers and HTTP errors", () => {
	it("truncates responses exceeding maxBytes via stream reading", async () => {
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("a".repeat(400)));
				controller.enqueue(encoder.encode("b".repeat(400)));
				controller.close();
			},
		});
		const fakeFetch = vi.fn(
			async () => new Response(stream, { status: 200, headers: { "content-type": "text/plain" } }),
		);
		const tool = setupExtension({
			fetch: fakeFetch as unknown as typeof fetch,
			lookup: publicLookup(),
			maxBytes: 500,
			maxChars: 10_000,
		});
		const result = await runTool(tool, { url: "https://example.com/big" });
		const text = textOf(result);
		expect(result.details?.bytes).toBe(500);
		expect(text).toContain("500 bytes");
		expect(text.length).toBeLessThan(600);
	});

	it("caps model output characters at maxChars with a truncation note", async () => {
		const fakeFetch = vi.fn(
			async () => new Response("x".repeat(1000), { headers: { "content-type": "text/plain" } }),
		);
		const tool = setupExtension({
			fetch: fakeFetch as unknown as typeof fetch,
			lookup: publicLookup(),
			maxChars: 100,
		});
		const result = await runTool(tool, { url: "https://example.com/long" });
		const text = textOf(result);
		expect(result.details?.truncated).toBe(true);
		expect(text).toContain("showing 100 of 1000 characters");
		expect(text.startsWith("x".repeat(100))).toBe(true);
	});

	it("times out slow requests and reports a timeout error (timeout clamped to 60s max)", async () => {
		const fakeFetch = vi.fn(
			(_input: string | URL | Request, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("The operation was aborted.", "AbortError"));
					});
				}),
		);
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const result = await runTool(tool, { url: "https://example.com/slow", timeout: 0.05 });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/timed out/i);
	});

	it("clamps user-supplied timeout above 60s to the 60s ceiling", async () => {
		vi.useFakeTimers();
		let observedSignal: AbortSignal | undefined;
		const fakeFetch = vi.fn(
			(_input: string | URL | Request, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					observedSignal = init?.signal ?? undefined;
					observedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
				}),
		);
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const pending = runTool(tool, { url: "https://example.com/slow", timeout: 500 });
		await vi.advanceTimersByTimeAsync(59_999);
		expect(observedSignal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		const result = await pending;
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("timed out after 60s");
	});

	it("surfaces HTTP 404 and 500 as isError: true with status and body snippet", async () => {
		const statuses: Array<[number, string, string]> = [
			[404, "Not Found", "Page not found on server"],
			[500, "Internal Server Error", "Database exploded trace-id=abc"],
		];
		for (const [status, statusText, snippet] of statuses) {
			const fakeFetch = vi.fn(async () => new Response(snippet, { status, statusText }));
			const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
			const result = await runTool(tool, { url: "https://example.com/missing" });
			expect(result.isError).toBe(true);
			expect(result.details?.status).toBe(status);
			expect(textOf(result)).toContain(String(status));
			expect(textOf(result)).toContain(snippet);
		}
	});

	it("propagates network errors and returns isError: true without throwing", async () => {
		const fakeFetch = vi.fn(async () => {
			throw new Error("connection refused");
		});
		const tool = setupExtension({ fetch: fakeFetch as unknown as typeof fetch, lookup: publicLookup() });
		const result = await runTool(tool, { url: "https://example.com/down" });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("connection refused");
	});
});
