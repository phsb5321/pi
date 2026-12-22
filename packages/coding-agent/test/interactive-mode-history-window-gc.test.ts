import { runInNewContext } from "node:vm";
import { ScrollView } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { renderLayoutFrame } from "../../tui/src/layout.ts";
import {
	HistoryContainer,
	LazyHistoryRow,
	TranscriptDocument,
} from "../src/modes/interactive/components/history-window.ts";
import { HEIGHT, WIDTH } from "./history-window-fixture.ts";

describe("windowed history: no renderer-owned garbage collection", () => {
	test("a bulk load schedules no timer and exposes no gc", () => {
		vi.useFakeTimers();
		try {
			const document = new TranscriptDocument();
			const chat = new HistoryContainer();
			for (let index = 0; index < 400; index++) {
				const marker = `bulk-row-${index}`;
				chat.addChild(new LazyHistoryRow(() => ({ render: () => [marker], invalidate() {} })));
			}
			document.addChild(chat);
			const scroll = new ScrollView(document, { primary: true });
			document.setWindowing(scroll);
			const before = runInNewContext("typeof gc");

			const frame = renderLayoutFrame(scroll, WIDTH, HEIGHT, () => {});

			expect(frame.lines.length).toBeGreaterThan(0);
			expect(vi.getTimerCount()).toBe(0);
			expect(runInNewContext("typeof gc")).toBe(before);
		} finally {
			vi.useRealTimers();
		}
	});
});
