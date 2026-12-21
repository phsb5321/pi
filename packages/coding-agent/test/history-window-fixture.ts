import { type Component, Container, ScrollView, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { expect } from "vitest";
import { getScrollViewBox, renderLayoutFrame } from "../../tui/src/layout.ts";
import { resolveScrollSourceLines, resolveSelectionSourceLines } from "../../tui/src/selection-window.ts";
import {
	HistoryContainer,
	LazyHistoryRow,
	TranscriptDocument,
} from "../src/modes/interactive/components/history-window.ts";

export const WIDTH = 64;
export const HEIGHT = 14;
/** Present in the tool row only once its output is expanded. */
export const EXPANDED_LINE = "only-on-expanded-output";

export const has = (lines: readonly string[] | undefined, marker: string) =>
	lines?.some((line) => line.includes(marker)) ?? false;

/** A click at content row `y` of the history document. */
export function click(y: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 1,
		y,
		screenX: 1,
		screenY: y,
		width: WIDTH,
		height: HEIGHT,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

/** `first` rows, then 200 short rows: past the overscan and under the bulk-load row count. */
export function setup(first: Component[]) {
	const chat = new HistoryContainer();
	for (const row of first) chat.addChild(row);
	for (let index = 0; index < 200; index++) {
		const marker = `history-row-${index}`;
		chat.addChild(
			new LazyHistoryRow(() => ({
				render: () => [marker],
				invalidate() {},
			})),
		);
	}
	const document = new TranscriptDocument();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	const scroll = new ScrollView(document, { primary: true });
	document.setWindowing(scroll);
	const frame = () => renderLayoutFrame(scroll, WIDTH, HEIGHT, () => {});
	return { document, scroll, frame };
}

/** One tool row that grows by a line when expanded, by command or by click. */
export function expandingToolRow() {
	let expanded = false;
	return new LazyHistoryRow(() => ({
		render: () => (expanded ? ["tool-row", EXPANDED_LINE] : ["tool-row"]),
		invalidate() {},
		setExpanded(next: boolean) {
			expanded = next;
		},
		handleMouse() {
			expanded = true;
			return { handled: true };
		},
	}));
}

/** A pinned tool row whose output grows by itself, as a running tool does. */
export function runningToolRow(initialLines: number) {
	let count = initialLines;
	const row = new LazyHistoryRow(() => ({
		render: () => Array.from({ length: count }, (_, index) => `running-tool-${index}`),
		invalidate() {},
	}));
	return {
		row,
		grow(next: number) {
			count = next;
		},
	};
}

/** Search, prompt jumps and whole-range copy read the lines the last frame painted. */
export function expectSourceToMatchPaint(
	frame: ReturnType<typeof renderLayoutFrame>,
	scroll: ScrollView,
	marker: string,
) {
	expect(has(frame.lines, marker), "paint shows the new line").toBe(true);
	const content = getScrollViewBox(frame, scroll)?.scrollContentLines;
	expect(has(content, marker), "fixture keeps stub rows, so consumers need the source").toBe(true);
	const search = resolveScrollSourceLines(frame, scroll);
	const selection = resolveSelectionSourceLines(frame, scroll, 0, (content?.length ?? 0) - 1);
	expect(has(search, marker), "search sees the new line").toBe(true);
	expect(has(selection, marker), "copy sees the new line").toBe(true);
	expect(search?.length).toBe(content?.length);
	expect(selection).toEqual(search);
}
