import type { TUI } from "@earendil-works/pi-tui";
import { type Component, getCapabilities, resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getScrollViewBox } from "../../tui/src/layout.ts";
import { resolveScrollSourceLines, resolveSelectionSourceLines } from "../../tui/src/selection-window.ts";
import {
	HistoryContainer,
	LazyHistoryRow,
	visitComponents,
} from "../src/modes/interactive/components/history-window.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, setTheme } from "../src/modes/interactive/theme/theme.ts";
import { setup } from "./history-window-fixture.ts";

// 1x1 transparent PNG.
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const IMAGE_RESULT = {
	content: [
		{ type: "text", text: "done" },
		{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
	],
	isError: false,
};

type Caches = { imageSources: unknown[]; imageComponents: unknown[] };

function toolRow(result: unknown = IMAGE_RESULT) {
	return new LazyHistoryRow(() => {
		const component = new ToolExecutionComponent(
			"test-tool",
			"test-call-1",
			{ foo: "bar" },
			{},
			undefined,
			{ requestRender() {} } as unknown as TUI,
			"/tmp",
		);
		component.updateResult(result as never);
		return component;
	});
}

const cachesOf = (row: LazyHistoryRow) => row.live as unknown as Caches;

/** The kitty image id is transport-internal per Image instance and has no screen-visible content. */
const normalizeImageIds = (lines: readonly string[]) => lines.map((line) => line.replace(/,i=\d+/, ",i=<id>"));

beforeEach(() => {
	initTheme("dark");
	setCapabilities({ ...getCapabilities(), images: "kitty" });
});

afterEach(() => {
	resetCapabilitiesCache();
	initTheme("dark");
});

describe("windowed history: exact-frame lifetime guarantees", () => {
	test("pin lifetime: a pinned row keeps one component across a scroll away and back", () => {
		let pinnedBuilds = 0;
		let plainBuilds = 0;
		const pinned = new LazyHistoryRow(() => {
			pinnedBuilds++;
			return { render: () => ["pinned-row"], invalidate() {} };
		});
		pinned.pin();
		const plain = new LazyHistoryRow(() => {
			plainBuilds++;
			return { render: () => ["plain-row"], invalidate() {} };
		});
		const { scroll, frame } = setup([pinned, plain]);

		frame();
		const pinnedComponent = pinned.live;
		expect(pinnedBuilds).toBe(1);

		// Scroll to the end of the 202-row transcript: both rows leave the window.
		scroll.scrollTo(10_000);
		const away = frame();
		expect(away.lines.some((line) => line.includes("pinned-row"))).toBe(false);
		expect(pinned.live, "a pinned row is never released").toBe(pinnedComponent);
		expect(plain.live, "an unpinned row is released off-window").toBeUndefined();

		scroll.scrollTo(0);
		const back = frame();
		expect(back.lines.some((line) => line.includes("pinned-row"))).toBe(true);
		expect(back.lines.some((line) => line.includes("plain-row"))).toBe(true);
		expect(pinned.live, "the pinned component is the same object").toBe(pinnedComponent);
		expect(pinnedBuilds, "a pinned row is never rebuilt").toBe(1);
		expect(plainBuilds, "a released row is rebuilt from its source").toBeGreaterThan(1);
	});

	test("cache visitor: settled-point eviction reaches a tool inside a lazy row", () => {
		const row = toolRow();
		row.pin();
		const { frame } = setup([row]);

		frame();
		expect(cachesOf(row).imageComponents).toHaveLength(1);
		expect(cachesOf(row).imageSources).toHaveLength(1);
		const before = frame().lines;

		const chat = new HistoryContainer();
		chat.addChild(row);
		visitComponents(chat, (component: Component) => {
			if (component instanceof ToolExecutionComponent) component.evictRenderCaches();
		});

		expect(cachesOf(row).imageComponents, "the visitor dropped the image caches").toHaveLength(0);
		expect(cachesOf(row).imageSources).toHaveLength(0);
		expect(normalizeImageIds(frame().lines), "the next frame rebuilds them byte-identically").toEqual(
			normalizeImageIds(before),
		);
	});

	test("image rehydration: a released row rebuilds its image rows byte-identically", () => {
		const row = toolRow();
		const { scroll, frame } = setup([row]);

		const before = frame().lines;
		expect(before.some((line) => line.length > 0)).toBe(true);

		// Release the row the way the document does off-window, then show it again.
		row.release();
		expect(row.live).toBeUndefined();
		scroll.scrollTo(0);
		const after = frame().lines;

		expect(normalizeImageIds(after)).toEqual(normalizeImageIds(before));
	});

	test("live theme change: a pinned tool and a selection repaint with the new theme", () => {
		const row = toolRow({ content: [{ type: "text", text: "tool output" }], isError: false });
		row.pin();
		const { document, scroll, frame } = setup([row]);

		const dark = frame();
		const darkContent = getScrollViewBox(dark, scroll)?.scrollContentLines ?? [];
		expect(darkContent.length).toBeGreaterThan(0);

		// A live theme switch invalidates the tree, as the theme controller does.
		setTheme("light");
		document.invalidate();
		const light = frame();
		const lightContent = getScrollViewBox(light, scroll)?.scrollContentLines ?? [];

		expect(lightContent).not.toEqual(darkContent);
		expect(lightContent.length, "the geometry survives the theme change").toBe(darkContent.length);
		const search = resolveScrollSourceLines(light, scroll);
		const selection = resolveSelectionSourceLines(light, scroll, 0, lightContent.length - 1);
		expect(search?.length, "search reads the same number of lines as paint").toBe(lightContent.length);
		expect(selection, "copy still reads what the frame painted").toEqual(search);
		expect(row.live, "the pinned tool keeps its component").toBeDefined();
	});
});
