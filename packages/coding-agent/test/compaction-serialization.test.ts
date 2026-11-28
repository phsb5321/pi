import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { serializeConversation } from "../src/core/compaction/utils.ts";

describe("serializeConversation", () => {
	it("should truncate long tool results", () => {
		const longContent = "x".repeat(5000);
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: longContent }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toContain("[Tool result]:");
		expect(result).toContain("[... 3000 more characters truncated]");
		expect(result).not.toContain("x".repeat(3000));
		// First 2000 chars should be present
		expect(result).toContain("x".repeat(2000));
	});

	it("should not truncate short tool results", () => {
		const shortContent = "x".repeat(1500);
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: shortContent }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe(`[Tool result]: ${shortContent}`);
		expect(result).not.toContain("truncated");
	});

	it("joins text blocks without separators and ignores images and empty results", () => {
		const image = { type: "image", data: "AA==", mimeType: "image/png" } as const;
		const toolResult = {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "read",
			isError: false,
			timestamp: 0,
		} as const;
		const result = serializeConversation([
			{ ...toolResult, content: [image, { type: "text", text: "" }] },
			{ ...toolResult, content: [{ type: "text", text: "left" }, image, { type: "text", text: "right" }] },
		]);
		expect(result).toBe("[Tool result]: leftright");
	});

	it.each([1998, 1999, 2000])("preserves surrogate pairs at the prefix boundary (%i)", (start) => {
		const head = "x".repeat(start);
		const suffix = "z".repeat(5000);
		const result = serializeConversation([
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				isError: false,
				timestamp: 0,
				content: [
					{ type: "text", text: `${head}\uD83D` },
					{ type: "text", text: "" },
					{ type: "text", text: `\uDCA1${suffix}` },
				],
			},
		]);
		const prefix = start === 1998 ? `${head}💡` : head;
		expect(result).toBe(
			`[Tool result]: ${prefix}\n\n[... ${start + 2 + suffix.length - 2000} more characters truncated]`,
		);
	});

	it("preserves the truncation count when one text block crosses a surrogate pair", () => {
		const head = "x".repeat(1999);
		const result = serializeConversation([
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: `${head}💡tail` }],
				isError: false,
				timestamp: 0,
			},
		]);
		expect(result).toBe(`[Tool result]: ${head}\n\n[... 5 more characters truncated]`);
	});

	it("should not truncate assistant or user messages", () => {
		const longText = "y".repeat(5000);
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: longText }],
				timestamp: Date.now(),
			},
			{
				role: "assistant",
				content: [{ type: "text", text: longText }],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).not.toContain("truncated");
		expect(result).toContain(longText);
	});

	it("should omit thinking", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private reasoning", thinkingSignature: "sig" },
					{ type: "text", text: "visible reply" },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
				],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe('[Assistant]: visible reply\n\n[Assistant tool calls]: read(path="a.ts")');
	});
});
