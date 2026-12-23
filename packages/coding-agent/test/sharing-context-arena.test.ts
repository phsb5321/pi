import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextArena, SessionBlocks, sha256Hex } from "../src/sharing/context-arena.ts";
import { internSessionText, releaseSessionText, textArenaStats } from "../src/sharing/text-arena.ts";

/** A text of `bytes` ASCII characters that starts with `label`, so that different labels give different texts. */
function longText(label: string, bytes = 2000): string {
	return `${label}:`.padEnd(bytes, "x");
}

describe("ContextArena", () => {
	it("keeps one block for equal texts and counts who holds it", () => {
		const arena = new ContextArena();
		const text = longText("shared");
		const first = arena.intern(text);
		const second = arena.intern(`${text.slice(0, 1000)}${text.slice(1000)}`);

		expect(second).toBe(first);
		expect(first).toBe(sha256Hex(text));
		expect(arena.get(first)).toBe(text);
		expect(arena.count(first)).toBe(2);
		expect(arena.stats()).toMatchObject({ blocks: 1, references: 2, bytes: 2000, referencedBytes: 4000 });

		expect(arena.release(first)).toBe(false);
		expect(arena.has(first)).toBe(true);
		expect(arena.release(first)).toBe(true);
		expect(arena.has(first)).toBe(false);
		expect(arena.stats()).toMatchObject({ blocks: 0, references: 0, bytes: 0, referencedBytes: 0 });
		expect(() => arena.get(first)).toThrow(RangeError);
		expect(() => arena.release(first)).toThrow(RangeError);
	});

	it("gives different texts different blocks and returns a large text exactly", () => {
		const arena = new ContextArena();
		const large = `${"línea con acentos y 日本語 🙂\n".repeat(8000)}fin`;
		const handle = arena.intern(large);
		const other = arena.intern(longText("other"));

		expect(other).not.toBe(handle);
		expect(arena.get(handle)).toBe(large);
		expect(arena.stats()).toMatchObject({ blocks: 2, bytes: Buffer.byteLength(large, "utf8") + 2000 });
	});
});

describe("SessionBlocks", () => {
	it("shares one block between two sessions and lets go of it with the last one", () => {
		const arena = new ContextArena();
		const one = new SessionBlocks(arena);
		const two = new SessionBlocks(arena);
		const text = longText("prompt");
		one.set("prompt", text);
		two.set("system", text);
		two.set("note", "short");

		expect(one.get("prompt")).toBe(text);
		expect(two.get("system")).toBe(text);
		expect(two.get("note")).toBe("short");
		expect(two.get("missing")).toBeUndefined();
		expect(two.names()).toEqual(["system", "note"]);
		expect(arena.stats()).toMatchObject({ blocks: 1, references: 2 });
		expect(two.stats()).toMatchObject({ names: 2, shared: 1, inline: 1 });

		// The same text again under the same name keeps its count.
		one.set("prompt", text);
		expect(arena.stats().references).toBe(2);

		one.dispose();
		expect(arena.stats()).toMatchObject({ blocks: 1, references: 1 });
		expect(two.delete("system")).toBe(true);
		expect(two.delete("system")).toBe(false);
		expect(arena.stats()).toMatchObject({ blocks: 0, references: 0 });
	});
});

describe("internSessionText", () => {
	beforeEach(() => {
		vi.stubEnv("PI_SHARED_TEXT_ARENA", "1");
		vi.stubEnv("PI_SHARED_HOST_PACKAGE", undefined);
	});

	afterEach(() => {
		for (const id of ["one", "two", "host"]) releaseSessionText(id);
	});

	function conversation() {
		const shared = longText("file");
		return {
			systemPrompt: longText("system"),
			messages: [
				{ role: "user", id: "m1", content: [{ type: "text", text: shared }] },
				{ role: "toolResult", toolCallId: "call-1", content: longText("result"), details: { again: [shared] } },
				{ role: "assistant", content: [{ type: "text", text: "short answer" }] },
			] as unknown[],
		};
	}

	it("replaces long strings by the arena's copy and leaves every value what it was", () => {
		const state = conversation();
		const before = structuredClone(state);
		internSessionText("one", state);

		expect(state).toEqual(before);
		expect(JSON.stringify(state)).toBe(JSON.stringify(before));
		// The file text is held twice by this session, the result and the system prompt once each.
		expect(textArenaStats()).toMatchObject({ sessions: 1, entries: 3, references: 4, hits: 1 });
		expect(textArenaStats().bytes).toBe(6000);
		expect(textArenaStats().referencedBytes).toBe(8000);

		// A second request with the same messages adds nothing.
		internSessionText("one", state);
		expect(textArenaStats()).toMatchObject({ entries: 3, references: 4 });
	});

	it("shares equal texts between sessions and lets go of them with each session", () => {
		const one = conversation();
		const two = conversation();
		internSessionText("one", one);
		internSessionText("two", two);

		expect(two).toEqual(conversation());
		expect(textArenaStats()).toMatchObject({ sessions: 2, entries: 3, references: 8, hits: 5 });

		releaseSessionText("one");
		expect(textArenaStats()).toMatchObject({ sessions: 1, entries: 3, references: 4 });
		releaseSessionText("two");
		expect(textArenaStats()).toMatchObject({ sessions: 0, entries: 0, references: 0 });
		releaseSessionText("two");
		releaseSessionText("never seen");
	});

	it("lets go of the texts of a message that left the list, and takes those of a new one", () => {
		const state = conversation();
		internSessionText("one", state);
		const [first, second, third] = state.messages;

		internSessionText("one", { messages: [second, third] });
		expect(textArenaStats()).toMatchObject({ entries: 3, references: 3 });

		const added = { role: "user", content: longText("new") };
		internSessionText("one", { messages: [second, third, added] });
		expect(textArenaStats()).toMatchObject({ entries: 4, references: 4 });
		expect(added.content).toBe(longText("new"));

		internSessionText("one", { messages: [first] });
		expect(textArenaStats()).toMatchObject({ entries: 2, references: 2 });
	});

	it("walks a message that holds itself once, and leaves alone what it cannot write", () => {
		const frozen = Object.freeze({ text: longText("frozen") });
		const message: Record<string, unknown> = { role: "custom", content: longText("cycle"), frozen };
		message.self = message;
		message.list = [message, frozen, new Map([["key", longText("in a map")]]), longText("element")];
		internSessionText("one", { messages: [message, "a bare string", null, 7] });

		expect(message.content).toBe(longText("cycle"));
		expect((message.list as unknown[])[3]).toBe(longText("element"));
		expect(frozen.text).toBe(longText("frozen"));
		expect(textArenaStats()).toMatchObject({ entries: 2, references: 2 });
	});

	it("counts the bytes of a text, not its length", () => {
		const justBelow = "é".repeat(255);
		const justAbove = "é".repeat(256);
		internSessionText("one", { messages: [{ content: justBelow }, { content: justAbove }] });

		expect(textArenaStats()).toMatchObject({ entries: 1, bytes: 512 });
	});

	it("takes and lets go of the system prompt", () => {
		const state = { systemPrompt: longText("system") };
		internSessionText("one", state);
		expect(state.systemPrompt).toBe(longText("system"));
		expect(textArenaStats()).toMatchObject({ entries: 1, references: 1 });

		internSessionText("one", { systemPrompt: longText("system") });
		expect(textArenaStats()).toMatchObject({ entries: 1, references: 1 });
		internSessionText("one", { systemPrompt: longText("changed") });
		expect(textArenaStats()).toMatchObject({ entries: 1, references: 1 });
		internSessionText("one", { systemPrompt: "short" });
		expect(textArenaStats()).toMatchObject({ entries: 0, references: 0 });
	});

	it("does nothing when the arena is off", () => {
		vi.stubEnv("PI_SHARED_TEXT_ARENA", undefined);
		const state = conversation();
		internSessionText("one", state);

		expect(state).toEqual(conversation());
		expect(textArenaStats()).toMatchObject({ sessions: 0, entries: 0 });
	});

	it("is on in a shared host unless it is switched off there", () => {
		vi.stubEnv("PI_SHARED_TEXT_ARENA", undefined);
		vi.stubEnv("PI_SHARED_HOST_PACKAGE", "/opt/pi");
		internSessionText("host", conversation());
		expect(textArenaStats()).toMatchObject({ sessions: 1, entries: 3 });
		releaseSessionText("host");

		vi.stubEnv("PI_SHARED_TEXT_ARENA", "0");
		internSessionText("host", conversation());
		expect(textArenaStats()).toMatchObject({ sessions: 0, entries: 0 });
	});
});
