import { describe, expect, test } from "vitest";
import { getScrollViewBox } from "../../tui/src/layout.ts";
import { LazyHistoryRow } from "../src/modes/interactive/components/history-window.ts";
import { click, runningToolRow, setup } from "./history-window-fixture.ts";

describe("windowed history: paint, scroll and mouse share one geometry", () => {
	test("a click lands on the first frame after a pinned tool grows", () => {
		const running = runningToolRow(1);
		running.row.pin();
		let clicks = 0;
		const target = new LazyHistoryRow(() => ({
			render: () => ["next-row-target"],
			invalidate() {},
			handleMouse() {
				clicks++;
				return { handled: true };
			},
		}));
		const { document, scroll, frame } = setup([running.row, target]);

		frame();
		running.grow(7);
		const after = frame();

		const y = after.lines.findIndex((line) => line.includes("next-row-target"));
		expect(y).toBe(7);
		const content = getScrollViewBox(after, scroll)?.scrollContentLines;
		expect(content?.slice(0, 8)).toEqual([
			"running-tool-0",
			"running-tool-1",
			"running-tool-2",
			"running-tool-3",
			"running-tool-4",
			"running-tool-5",
			"running-tool-6",
			"next-row-target",
		]);
		// The running tool grew from 1 to 7 lines: 7 + 1 target + 200 stub rows.
		expect(content?.length).toBe(208);

		document.handleMouse(click(y));
		expect(clicks, "first paint reaches the target").toBe(1);
	});
});
