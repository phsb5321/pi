import { describe, expect, test } from "vitest";
import { resolveScrollSourceLines } from "../../tui/src/selection-window.ts";
import {
	click,
	EXPANDED_LINE,
	expandingToolRow,
	expectSourceToMatchPaint,
	has,
	runningToolRow,
	setup,
} from "./history-window-fixture.ts";

describe("windowed history: search and copy agree with paint after a row mutation", () => {
	test("expansion by command reaches search and copy in the same frame", () => {
		const row = expandingToolRow();
		row.pin();
		const { scroll, frame } = setup([row]);
		const before = frame();
		const oldSource = resolveScrollSourceLines(before, scroll);
		expect(oldSource && has(oldSource, EXPANDED_LINE)).toBe(false);
		expect(oldSource?.length).toBe(201);

		row.setExpanded(true);
		const after = frame();

		expectSourceToMatchPaint(after, scroll, EXPANDED_LINE);
		expect(resolveScrollSourceLines(after, scroll)?.length).toBe(202);
	});

	test("expansion by click reaches search and copy in the same frame", () => {
		const row = expandingToolRow();
		const { document, scroll, frame } = setup([row]);
		const before = frame();
		expect(has(resolveScrollSourceLines(before, scroll), EXPANDED_LINE)).toBe(false);

		expect(document.handleMouse(click(0))).toMatchObject({ handled: true });
		const after = frame();

		expectSourceToMatchPaint(after, scroll, EXPANDED_LINE);
		expect(resolveScrollSourceLines(after, scroll)?.length).toBe(202);
	});

	test("an in-place update of a pinned tool reaches search and copy in the same frame", () => {
		const running = runningToolRow(1);
		running.row.pin();
		const { scroll, frame } = setup([running.row]);

		frame();
		// Model tool_execution_update, which calls the pinned component and never the row.
		running.grow(7);
		const after = frame();

		expectSourceToMatchPaint(after, scroll, "running-tool-6");
	});
});
