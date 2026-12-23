import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoalescingFetch, type FetchFunction, sharedFetchFor } from "../src/sharing/fetch-coalesce.ts";

/** A local upstream that counts its requests and streams an answer in pieces, held back where a test asks. */
interface Upstream {
	url: string;
	hits: number;
	/** Responses whose connection ended before the answer did. */
	cut: number;
	/** `/sse` waits for this between its first piece and the rest; `/held` waits for it before the head. */
	gate: Promise<void> | undefined;
	server: Server;
}

function tick(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 2));
}

async function answer(upstream: Upstream, request: IncomingMessage, response: ServerResponse): Promise<void> {
	upstream.hits++;
	const parts: Buffer[] = [];
	for await (const part of request) parts.push(part as Buffer);
	response.on("error", () => {});
	response.on("close", () => {
		if (!response.writableEnded) upstream.cut++;
	});
	if (request.url === "/empty") {
		response.writeHead(204).end();
		return;
	}
	if (request.url === "/held") await upstream.gate;
	response.writeHead(200, {
		"content-type": "text/event-stream",
		"x-upstream": "yes",
		"set-cookie": ["a=1", "b=2"],
	});
	response.write("data: first\n\n");
	if (request.url === "/sse") await upstream.gate;
	for (const word of ["second", "third"]) {
		await tick();
		response.write(`data: ${word}\n\n`);
	}
	await tick();
	// The request body comes back, so that different requests have different answers.
	response.end(`data: ${Buffer.concat(parts).toString("utf8")}\n\n`);
}

async function startUpstream(): Promise<Upstream> {
	const upstream: Upstream = { url: "", hits: 0, cut: 0, gate: undefined, server: createServer() };
	// A client that left in the middle of a request is no failure of a test.
	upstream.server.on("request", (request, response) => void answer(upstream, request, response).catch(() => {}));
	await new Promise<void>((resolve) => upstream.server.listen(0, "127.0.0.1", resolve));
	upstream.url = `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}`;
	return upstream;
}

/** Closes the gate of the upstream and returns the function that opens it. */
function closeGate(upstream: Upstream): () => void {
	let open = () => {};
	upstream.gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	return open;
}

async function readChunks(response: Response): Promise<string[]> {
	const chunks: string[] = [];
	for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
		chunks.push(Buffer.from(chunk).toString("utf8"));
	}
	return chunks;
}

function post(body: string, headers: Record<string, string> = {}, signal?: AbortSignal): RequestInit {
	return { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal };
}

function bytes(text: string): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(text);
}

const ANSWER = "data: first\n\ndata: second\n\ndata: third\n\ndata: ";

describe("createCoalescingFetch", () => {
	let upstream: Upstream;

	beforeEach(async () => {
		vi.stubEnv("PI_SHARED_FETCH", undefined);
		upstream = await startUpstream();
	});

	afterEach(async () => {
		upstream.server.closeAllConnections();
		await new Promise((resolve) => upstream.server.close(resolve));
	});

	it("sends two identical requests in flight once and gives both the same answer", async () => {
		const shared = createCoalescingFetch(fetch);
		const [first, second] = await Promise.all([
			shared(`${upstream.url}/sse`, post('{"prompt":"hello"}')),
			shared(`${upstream.url}/sse`, post('{"prompt":"hello"}')),
		]);

		expect(upstream.hits).toBe(1);
		expect(shared.stats()).toMatchObject({ upstreamCalls: 1, joined: 1, forwarded: 0 });
		for (const response of [first, second]) {
			expect(response).toBeInstanceOf(Response);
			expect(response.status).toBe(200);
			expect(response.statusText).toBe("OK");
			expect(response.ok).toBe(true);
			expect(response.url).toBe(`${upstream.url}/sse`);
			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expect(response.headers.get("x-upstream")).toBe("yes");
			expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
		}
		expect([...first.headers]).toEqual([...second.headers]);

		// The second caller reads only after the first has everything: it loses nothing.
		const firstChunks = await readChunks(first);
		const secondChunks = await readChunks(second);
		expect(firstChunks.join("")).toBe(`${ANSWER}{"prompt":"hello"}\n\n`);
		expect(secondChunks).toEqual(firstChunks);
		expect(shared.stats().inFlight).toBe(0);
	});

	it("gives every caller chunks of its own", async () => {
		const shared = createCoalescingFetch(fetch);
		const [first, second] = await Promise.all([
			shared(`${upstream.url}/sse`, post("same")),
			shared(`${upstream.url}/sse`, post("same")),
		]);
		const firstReader = first.body?.getReader();
		const secondReader = second.body?.getReader();
		const mine = await firstReader?.read();
		mine?.value?.fill(0);
		const theirs = await secondReader?.read();

		expect(Buffer.from(theirs?.value ?? []).toString("utf8")).toContain("data: first");
		await firstReader?.cancel();
		await secondReader?.cancel();
	});

	it("does not share requests that differ in the body or in a header", async () => {
		const shared = createCoalescingFetch(fetch);
		const answers = await Promise.all([
			shared(`${upstream.url}/sse`, post("one")),
			shared(`${upstream.url}/sse`, post("two")),
			shared(`${upstream.url}/sse`, post("one", { authorization: "Bearer one" })),
			shared(`${upstream.url}/sse`, post("one", { authorization: "Bearer two" })),
			// The value of a header counts as it is: another case is another credential.
			shared(`${upstream.url}/sse`, post("one", { authorization: "Bearer ONE" })),
			// A string and bytes with the same content are sent with different content types.
			shared(`${upstream.url}/sse`, { method: "POST", body: "raw" }),
			shared(`${upstream.url}/sse`, { method: "POST", body: bytes("raw") }),
		]);
		const bodies = await Promise.all(answers.map(async (answer) => (await readChunks(answer)).join("")));

		expect(upstream.hits).toBe(7);
		expect(shared.stats()).toMatchObject({ upstreamCalls: 7, joined: 0 });
		expect(bodies[0]).toBe(`${ANSWER}one\n\n`);
		expect(bodies[1]).toBe(`${ANSWER}two\n\n`);
	});

	it("shares requests whose header names differ only in case", async () => {
		const shared = createCoalescingFetch(fetch);
		const answers = await Promise.all([
			shared(`${upstream.url}/sse`, post("one", { "X-Tenant": "a" })),
			shared(new URL(`${upstream.url}/sse`), post("one", { "x-tenant": "a" })),
		]);
		await Promise.all(answers.map(readChunks));

		expect(upstream.hits).toBe(1);
	});

	it("sends an identical request again after the first has ended", async () => {
		const shared = createCoalescingFetch(fetch);
		const first = await shared(`${upstream.url}/sse`, post("again"));
		const firstBody = (await readChunks(first)).join("");
		const second = await shared(`${upstream.url}/sse`, post("again"));
		const secondBody = (await readChunks(second)).join("");

		expect(upstream.hits).toBe(2);
		expect(secondBody).toBe(firstBody);
		expect(shared.stats()).toMatchObject({ inFlight: 0, upstreamCalls: 2, joined: 0 });
	});

	it("lets a caller join late and read the answer from its first byte", async () => {
		const shared = createCoalescingFetch(fetch);
		const open = closeGate(upstream);
		const first = await shared(`${upstream.url}/sse`, post("late"));
		const reader = first.body?.getReader();
		const head = await reader?.read();
		expect(Buffer.from(head?.value ?? []).toString("utf8")).toBe("data: first\n\n");

		const second = await shared(`${upstream.url}/sse`, post("late"));
		open();
		const body = (await readChunks(second)).join("");
		await reader?.cancel();

		expect(upstream.hits).toBe(1);
		expect(body).toBe(`${ANSWER}late\n\n`);
	});

	it("keeps the answer for the others when one caller aborts while it waits", async () => {
		const shared = createCoalescingFetch(fetch);
		const open = closeGate(upstream);
		const leaving = new AbortController();
		const first = shared(`${upstream.url}/held`, post("abort", {}, leaving.signal));
		const second = shared(`${upstream.url}/held`, post("abort"));
		await vi.waitFor(() => expect(upstream.hits).toBe(1));

		leaving.abort();
		await expect(first).rejects.toMatchObject({ name: "AbortError" });
		open();
		const body = (await readChunks(await second)).join("");

		expect(body).toBe(`${ANSWER}abort\n\n`);
		expect(upstream.hits).toBe(1);
		expect(upstream.cut).toBe(0);
	});

	it("keeps the answer for the others when one caller aborts while it reads", async () => {
		const shared = createCoalescingFetch(fetch);
		const open = closeGate(upstream);
		const leaving = new AbortController();
		const [first, second] = await Promise.all([
			shared(`${upstream.url}/sse`, post("abort", {}, leaving.signal)),
			shared(`${upstream.url}/sse`, post("abort")),
		]);
		const reader = first.body?.getReader();
		await reader?.read();

		leaving.abort(new Error("the caller left"));
		await expect(reader?.read()).rejects.toThrow("the caller left");
		open();
		const body = (await readChunks(second)).join("");

		expect(body).toBe(`${ANSWER}abort\n\n`);
		expect(upstream.hits).toBe(1);
		expect(upstream.cut).toBe(0);
	});

	it("aborts the upstream call when its last caller has left", async () => {
		const shared = createCoalescingFetch(fetch);
		closeGate(upstream);
		const one = new AbortController();
		const two = new AbortController();
		const first = shared(`${upstream.url}/held`, post("gone", {}, one.signal));
		const second = shared(`${upstream.url}/held`, post("gone", {}, two.signal));
		await vi.waitFor(() => expect(upstream.hits).toBe(1));

		one.abort();
		await expect(first).rejects.toMatchObject({ name: "AbortError" });
		expect(upstream.cut).toBe(0);
		two.abort();
		await expect(second).rejects.toMatchObject({ name: "AbortError" });

		await vi.waitFor(() => expect(upstream.cut).toBe(1));
		expect(shared.stats().inFlight).toBe(0);
		// A request that comes now starts a call of its own.
		upstream.gate = undefined;
		await readChunks(await shared(`${upstream.url}/held`, post("gone")));
		expect(upstream.hits).toBe(2);
	});

	it("starts a call of its own for an answer that is longer than the join window", async () => {
		const shared = createCoalescingFetch(fetch, { joinBytes: 4 });
		const open = closeGate(upstream);
		const first = await shared(`${upstream.url}/sse`, post("long"));
		const reader = first.body?.getReader();
		await reader?.read();
		expect(shared.stats().inFlight).toBe(0);

		const second = await shared(`${upstream.url}/sse`, post("long"));
		open();
		let body = "data: first\n\n";
		for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
			body += Buffer.from(part.value).toString("utf8");
		}

		expect(upstream.hits).toBe(2);
		expect(body).toBe(`${ANSWER}long\n\n`);
		expect((await readChunks(second)).join("")).toBe(`${ANSWER}long\n\n`);
	});

	it("forwards every call when PI_SHARED_FETCH is 0", async () => {
		vi.stubEnv("PI_SHARED_FETCH", "0");
		const shared = createCoalescingFetch(fetch);
		const answers = await Promise.all([
			shared(`${upstream.url}/sse`, post("off")),
			shared(`${upstream.url}/sse`, post("off")),
		]);
		await Promise.all(answers.map(readChunks));

		expect(upstream.hits).toBe(2);
		expect(shared.stats()).toMatchObject({ upstreamCalls: 0, joined: 0, forwarded: 2 });

		vi.stubEnv("PI_SHARED_FETCH", "false");
		await readChunks(await shared(`${upstream.url}/sse`, post("off")));
		expect(shared.stats().forwarded).toBe(3);
	});

	it("forwards requests it cannot share", async () => {
		const shared = createCoalescingFetch(fetch);
		const stream = () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes("streamed"));
					controller.close();
				},
			});
		const answers = await Promise.all([
			shared(`${upstream.url}/sse`),
			shared(`${upstream.url}/sse`),
			shared(new Request(`${upstream.url}/sse`, post("request"))),
			shared(new Request(`${upstream.url}/sse`, post("request"))),
			shared(`${upstream.url}/sse`, { method: "POST", body: stream(), duplex: "half" } as RequestInit),
			shared(`${upstream.url}/sse`, { method: "POST", body: stream(), duplex: "half" } as RequestInit),
		]);
		await Promise.all(answers.map(readChunks));

		expect(upstream.hits).toBe(6);
		expect(shared.stats()).toMatchObject({ upstreamCalls: 0, joined: 0, forwarded: 6 });
	});

	it("gives an answer without a body to the first caller and sends the others by themselves", async () => {
		const shared = createCoalescingFetch(fetch);
		const [first, second] = await Promise.all([
			shared(`${upstream.url}/empty`, post("nothing")),
			shared(`${upstream.url}/empty`, post("nothing")),
		]);

		expect(first.status).toBe(204);
		expect(second.status).toBe(204);
		expect(upstream.hits).toBe(2);
		expect(shared.stats()).toMatchObject({ inFlight: 0, upstreamCalls: 1, joined: 1, forwarded: 1 });
	});
});

describe("createCoalescingFetch with a fetch of its own", () => {
	beforeEach(() => {
		vi.stubEnv("PI_SHARED_FETCH", undefined);
	});

	it("rejects every caller with the error of the upstream call and forgets the call", async () => {
		const failure = new Error("no route");
		let calls = 0;
		const shared = createCoalescingFetch(async () => {
			calls++;
			throw failure;
		});
		const first = shared("http://upstream.invalid/v1", post("x"));
		const second = shared("http://upstream.invalid/v1", post("x"));

		await expect(first).rejects.toBe(failure);
		await expect(second).rejects.toBe(failure);
		expect(calls).toBe(1);
		expect(shared.stats().inFlight).toBe(0);

		await expect(shared("http://upstream.invalid/v1", post("x"))).rejects.toBe(failure);
		expect(calls).toBe(2);
	});

	it("gives every caller the chunks that came before the body broke off, then the error", async () => {
		const failure = new Error("cut");
		const shared = createCoalescingFetch(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes("one"));
						},
						pull(controller) {
							controller.error(failure);
						},
					}),
				),
		);
		const answers = await Promise.all([
			shared("http://upstream.invalid/v1", post("x")),
			shared("http://upstream.invalid/v1", post("x")),
		]);

		for (const answer of answers) {
			const reader = answer.body?.getReader();
			const part = await reader?.read();
			expect(Buffer.from(part?.value ?? []).toString("utf8")).toBe("one");
			await expect(reader?.read()).rejects.toBe(failure);
		}
	});

	it("passes the first caller's request on with every option and a signal of the flight", async () => {
		const seen: { input: unknown; init: RequestInit | undefined }[] = [];
		const base: FetchFunction = async (input, init) => {
			seen.push({ input, init });
			return new Response("ok");
		};
		const shared = createCoalescingFetch(base);
		const caller = new AbortController();
		const headers = { "x-one": "1" };
		const init = { method: "POST", headers, body: "payload", signal: caller.signal, redirect: "manual" } as const;
		const answers = await Promise.all([
			shared("http://upstream.invalid/v1", init),
			shared("http://upstream.invalid/v1", { ...init, signal: undefined }),
			// Another option makes another request.
			shared("http://upstream.invalid/v1", { ...init, redirect: "follow" }),
		]);

		expect(await Promise.all(answers.map((answer) => answer.text()))).toEqual(["ok", "ok", "ok"]);
		expect(seen).toHaveLength(2);
		expect(seen[0].input).toBe("http://upstream.invalid/v1");
		expect(seen[0].init).toMatchObject({ method: "POST", body: "payload", redirect: "manual" });
		expect(seen[0].init?.headers).toBe(headers);
		expect(seen[0].init?.signal).toBeInstanceOf(AbortSignal);
		expect(seen[0].init?.signal).not.toBe(caller.signal);
	});

	it("hands an answer that is not a Response to the first caller as it is", async () => {
		const answer = { status: 200, body: null };
		let calls = 0;
		const base = (async () => {
			calls++;
			return answer;
		}) as unknown as FetchFunction;
		const shared = createCoalescingFetch(base);
		const answers = await Promise.all([
			shared("http://upstream.invalid/v1", post("x")),
			shared("http://upstream.invalid/v1", post("x")),
		]);

		expect(answers[0]).toBe(answer);
		expect(answers[1]).toBe(answer);
		expect(calls).toBe(2);
	});
});

describe("sharedFetchFor", () => {
	it("gives one wrapper per fetch and leaves a wrapper as it is", () => {
		const base: FetchFunction = async () => new Response("ok");
		const other: FetchFunction = async () => new Response("ok");
		const shared = sharedFetchFor(base);

		expect(sharedFetchFor(base)).toBe(shared);
		expect(sharedFetchFor(other)).not.toBe(shared);
		expect(sharedFetchFor(shared)).toBe(shared);
		expect(sharedFetchFor(createCoalescingFetch(base))).not.toBe(shared);
	});
});
