import { describe, expect, it } from "vitest";
import { concat, fullRebuild, PrefixCache, PrefixCacheError, prefixKey } from "../src/sharing/prefix-cache.ts";

function message(role: string, text: string): { role: string; content: { type: string; text: string }[] } {
	return { role, content: [{ type: "text", text }] };
}

/** The code of the `PrefixCacheError` that `run` throws. */
function errorCode(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error instanceof PrefixCacheError ? error.code : error;
	}
	return undefined;
}

describe("PrefixCache", () => {
	it("serializes only the messages that are new in a turn and gives the bytes of a full rebuild", () => {
		const cache = new PrefixCache();
		const session = cache.openSession();
		const messages = [message("system", "be brief"), message("user", "héllo \u{1F642}")];
		const first = session.turn(messages);

		expect(first).toMatchObject({ messages: 2, reused: 0, serialized: 2 });
		expect(Buffer.from(concat(first.chunks)).toString("utf8")).toBe(JSON.stringify(messages));

		// The list of the next turn, handed over as a copy: content decides, not the objects.
		const next = [...structuredClone(messages), message("assistant", "hi")];
		const second = session.turn(next);
		const rebuilt = fullRebuild(next);

		expect(second).toMatchObject({ messages: 3, reused: 2, serialized: 1 });
		expect(second.key).toBe(rebuilt.key);
		expect(second.key).toBe(prefixKey(next));
		expect(second.tokens).toBe(rebuilt.tokens);
		expect(second.byteLength).toBe(rebuilt.bytes.byteLength);
		expect(Buffer.from(concat(second.chunks)).equals(Buffer.from(rebuilt.bytes))).toBe(true);
		expect(cache.lookup(second.key)).toEqual({ messages: 3, byteLength: second.byteLength, tokens: second.tokens });
		expect(cache.verify()).toBe(0);
	});

	it("shares a prefix between sessions and gives a changed message a new key", () => {
		const cache = new PrefixCache();
		const one = cache.openSession();
		const two = cache.openSession();
		const prefix = [message("system", "be brief"), message("user", "hello")];
		const original = one.turn([...prefix, message("assistant", "hi")]);
		const shared = two.turn([...structuredClone(prefix), message("assistant", "hi")]);
		const changed = two.turn([...prefix, message("assistant", "hi!")]);

		expect(shared).toMatchObject({ reused: 3, serialized: 0 });
		expect(shared.key).toBe(original.key);
		expect(changed).toMatchObject({ reused: 2, serialized: 1 });
		expect(changed.key).not.toBe(original.key);
		expect(cache.stats()).toMatchObject({ sessions: 2, generations: 4, turns: 3 });
	});

	it("refuses a turn of a closed session and releases what only that session held", () => {
		const cache = new PrefixCache();
		const session = cache.openSession();
		session.turn([message("user", "hello")]);
		expect(cache.stats()).toMatchObject({ sessions: 1, generations: 1 });

		session.close();
		session.close();
		expect(session.closed).toBe(true);
		expect(cache.stats()).toMatchObject({ sessions: 0, generations: 0, retainedBytes: 0 });
		expect(() => session.turn([])).toThrow(PrefixCacheError);
		expect(() => session.turn([])).toThrow("the session is closed");
		expect(errorCode(() => session.turn([]))).toBe("closed");
	});

	it("refuses a value that is not JSON without changing the cache", () => {
		const cache = new PrefixCache();
		const session = cache.openSession();
		session.turn([message("user", "hello")]);

		expect(errorCode(() => session.turn([message("user", "hello"), { when: new Date(0) }]))).toBe("not-json");
		expect(cache.stats()).toMatchObject({ generations: 1, errors: 1 });
	});
});
