import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
	type Component,
	Container,
	dispatchMouseEvent,
	type ScrollView,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";

/** Stub rows match the S11 render-memo stubs: `""` keeps a blank row, `"\u0000"` marks a non-blank one. */
const STUB_ROW = "\u0000";
/** Rows kept materialized beyond the viewport on each side, on top of one viewport height. */
const WINDOW_MARGIN_ROWS = 64;
/** Rows measured in one render that count as a bulk load (resume, rebuild) worth one collection. */
const BULK_LOAD_ROWS = 256;
const BULK_LOAD_COLLECT_DELAY_MS = 1500;

/** True when two rendered line arrays hold the same text. */
function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let index = 0; index < a.length; index++) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}

/**
 * One transcript history row rebuilt from its source on demand.
 *
 * Off-window the row keeps only its height and blankness for the last width. The component,
 * its render caches and its preview caches are released. `render()` always returns real lines,
 * rebuilding the component when needed. Only `TranscriptDocument` asks for stubs.
 */
export class LazyHistoryRow implements Component {
	private readonly build: () => Component;
	private component: Component | undefined;
	private memoWidth: number | undefined;
	private blank: Uint8Array | undefined;
	/** Text of the last render, while the row is live: the signal that the row changed. */
	private lastLines: readonly string[] | undefined;
	/** Bumped on every change that can alter the row's rendered content. */
	private revision = 0;
	private pinned = false;

	constructor(build: () => Component) {
		this.build = build;
	}

	/** The live component, or undefined while the row is released. */
	get live(): Component | undefined {
		return this.component;
	}

	/**
	 * Revision of the row's content. The source snapshot (search, copy, prompt jumps) keys on it,
	 * so a row that changed never serves text from an older snapshot.
	 */
	get contentRevision(): number {
		return this.revision;
	}

	/** Height at `width` from the last real render, without building the component. */
	measuredHeight(width: number): number | undefined {
		return this.memoWidth === width ? this.blank?.length : undefined;
	}

	render(width: number): readonly string[] {
		this.component ??= this.build();
		const lines = this.component.render(width);
		// A live component can change without the row being told (a running tool grows). The text
		// itself is the signal: different text means the source snapshot taken earlier is stale.
		if (this.lastLines !== undefined && !sameLines(this.lastLines, lines)) this.revision++;
		this.lastLines = lines;
		this.memoWidth = width;
		const blank = new Uint8Array(lines.length);
		for (let index = 0; index < lines.length; index++) blank[index] = lines[index] === "" ? 1 : 0;
		this.blank = blank;
		return lines;
	}

	/** Blankness-preserving stub rows for the last measured width. */
	stub(): string[] {
		const blank = this.blank ?? new Uint8Array(0);
		const lines = new Array<string>(blank.length);
		for (let index = 0; index < blank.length; index++) lines[index] = blank[index] ? "" : STUB_ROW;
		return lines;
	}

	/** Drop the component (not the height memo) unless the row is pinned. */
	release(): void {
		if (this.pinned) return;
		this.component = undefined;
		this.lastLines = undefined;
	}

	/** Build and keep the component for good, e.g. a tool call still waiting for its live result. */
	pin(): Component {
		this.pinned = true;
		this.component ??= this.build();
		return this.component;
	}

	/**
	 * Source state changed (a tool result arrived, a display setting changed). An unpinned row
	 * drops its component and height so the next render rebuilds from current state. A pinned
	 * row returns its component so the caller can update it in place.
	 */
	refresh(): Component | undefined {
		this.revision++;
		this.memoWidth = undefined;
		this.blank = undefined;
		if (this.pinned) return this.component;
		this.component = undefined;
		this.lastLines = undefined;
		return undefined;
	}

	setExpanded(expanded: boolean): void {
		const live = this.refresh() as { setExpanded?: (expanded: boolean) => void } | undefined;
		live?.setExpanded?.(expanded);
	}

	setOutputPad(padding: number): void {
		const live = this.refresh() as { setOutputPad?: (padding: number) => void } | undefined;
		live?.setOutputPad?.(padding);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		if (!this.component) return undefined;
		const result = dispatchMouseEvent(this.component, event);
		// A click can change per-row state (expand one tool row). Keep that state: never release the row again.
		if (result && (event.type === "press" || event.type === "click")) {
			this.pinned = true;
			// The row's own state changed, so its height and text can differ from the memo.
			this.revision++;
			this.memoWidth = undefined;
			this.blank = undefined;
		}
		return result;
	}

	invalidate(): void {
		this.revision++;
		this.component?.invalidate();
		this.memoWidth = undefined;
		this.blank = undefined;
	}
}

/** The chat history container. `TranscriptDocument` windows its rows; alone it renders like `Container`. */
export class HistoryContainer extends Container {}

interface SourceLines {
	width: number;
	leaves: Component[];
	parts: (readonly string[] | undefined)[];
	/** Content revision of every row when the snapshot was taken. */
	revisions: number[];
	lines: string[];
}

interface RenderedWindow {
	width: number;
	start: number;
	end: number;
	totalHeight: number;
	leaves: Component[];
	heights: Int32Array;
}

/**
 * The scrollable transcript document. With windowing on (fullscreen renderer), rows of every
 * `HistoryContainer` child outside the viewport +/- (viewport + 64 rows) render as stubs and drop
 * their components. The layout asks `needsRender()` after a scroll so newly visible rows are built
 * in the same frame. `renderSource()` gives real lines everywhere for search, prompt jumps and copy.
 */
export class TranscriptDocument extends Container {
	private scrollView: ScrollView | undefined;
	private windowing = false;
	private rendered: RenderedWindow | undefined;
	/** Full source lines for search, prompt jumps and copy; weak so an idle seat does not keep them. */
	private source: WeakRef<SourceLines> | undefined;
	private collectTimer: NodeJS.Timeout | undefined;

	/** Turn windowing on for the fullscreen renderer; the regular renderer needs every real line. */
	setWindowing(scrollView: ScrollView | undefined): void {
		this.scrollView = scrollView;
		this.windowing = scrollView !== undefined;
		this.rendered = undefined;
	}

	/** True when the viewport moved outside the rows the last render materialized. */
	needsRender(): boolean {
		const rendered = this.rendered;
		const view = this.scrollView;
		if (!this.windowing || !rendered || !view) return false;
		const { top, height } = this.viewportRows(view, rendered.totalHeight);
		return top < rendered.start || top + height > rendered.end;
	}

	override invalidate(): void {
		this.source = undefined;
		super.invalidate();
	}

	/**
	 * Real lines for every row (no stubs), for consumers that need glyphs: search, prompt jumps,
	 * copy. Rows are built one at a time and released again; the result is reused until a row or
	 * live child changes.
	 */
	renderSource(width: number): readonly string[] {
		if (!this.windowing) return super.render(width);
		const leaves = this.leaves();
		const cached = this.source?.deref();
		if (cached && this.sourceStillValid(cached, width, leaves)) return cached.lines;
		const parts = new Array<readonly string[] | undefined>(leaves.length);
		const revisions = new Array<number>(leaves.length);
		const lines: string[] = [];
		for (let index = 0; index < leaves.length; index++) {
			const leaf = leaves[index]!;
			let part: readonly string[];
			if (leaf instanceof LazyHistoryRow) {
				const wasLive = leaf.live !== undefined;
				part = leaf.render(width);
				if (!wasLive) leaf.release();
				// The revision after the render: rendering a row can be the change itself.
				revisions[index] = leaf.contentRevision;
			} else {
				part = leaf.render(width);
				parts[index] = part;
				revisions[index] = 0;
			}
			for (const line of part) lines.push(line);
		}
		this.source = new WeakRef({ width, leaves, parts, revisions, lines });
		return lines;
	}

	private sourceStillValid(source: SourceLines, width: number, leaves: Component[]): boolean {
		if (source.width !== width || source.leaves.length !== leaves.length) return false;
		for (let index = 0; index < leaves.length; index++) {
			const leaf = leaves[index]!;
			if (leaf !== source.leaves[index]) return false;
			if (leaf instanceof LazyHistoryRow) {
				// The row's own revision: a row that expanded or whose live tool grew moved it.
				if (leaf.contentRevision !== source.revisions[index]) return false;
			} else if (leaf.render(width) !== source.parts[index]) return false;
		}
		return true;
	}

	private leaves(): Component[] {
		const leaves: Component[] = [];
		for (const child of this.children) {
			if (child instanceof HistoryContainer) leaves.push(...child.children);
			else leaves.push(child);
		}
		return leaves;
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		const rendered = this.rendered;
		if (!this.windowing || !rendered || rendered.width !== event.width) return super.handleMouse(event);
		if (event.y < 0 || event.y >= event.height) return undefined;
		let y = 0;
		for (let index = 0; index < rendered.leaves.length; index++) {
			const height = rendered.heights[index]!;
			if (event.y < y + height) {
				return dispatchMouseEvent(rendered.leaves[index]!, { ...event, y: event.y - y, height });
			}
			y += height;
		}
		return undefined;
	}

	override render(width: number): readonly string[] {
		if (!this.windowing || !this.scrollView) {
			this.rendered = undefined;
			return super.render(width);
		}
		const leaves = this.leaves();

		// Pass 1: heights, and the lines of every live row. A live row (a pinned tool that is
		// still running) can change without the row being told, so it is rendered here and these
		// lines are the ones painted below: one geometry for paint, scroll and mouse dispatch.
		const heights = new Int32Array(leaves.length);
		const rowLines = new Array<readonly string[] | undefined>(leaves.length);
		let totalHeight = 0;
		let measured = 0;
		for (let index = 0; index < leaves.length; index++) {
			const leaf = leaves[index]!;
			if (leaf instanceof LazyHistoryRow) {
				if (leaf.live !== undefined) {
					const part = leaf.render(width);
					rowLines[index] = part;
					heights[index] = part.length;
				} else {
					// A released row renders from its source, so its measured height still holds.
					let height = leaf.measuredHeight(width);
					if (height === undefined) {
						height = leaf.render(width).length;
						leaf.release();
						measured++;
					}
					heights[index] = height;
				}
			} else {
				const real = leaf.render(width);
				rowLines[index] = real;
				heights[index] = real.length;
			}
			totalHeight += heights[index]!;
		}

		// Pass 2: real lines inside the window, stubs outside it.
		const { top, height } = this.viewportRows(this.scrollView, totalHeight);
		const margin = height + WINDOW_MARGIN_ROWS;
		const start = top - margin;
		const end = top + height + margin;
		const out: string[] = [];
		let y = 0;
		for (let index = 0; index < leaves.length; index++) {
			const leaf = leaves[index]!;
			let rowHeight = heights[index]!;
			const visible = y < end && y + rowHeight > start;
			let part = rowLines[index];
			if (leaf instanceof LazyHistoryRow) {
				if (visible) {
					// A row that was released is built now; a live one was rendered in pass 1.
					part ??= leaf.render(width);
				} else {
					part = leaf.stub();
					leaf.release();
				}
			}
			// A row that renders taller than it was measured shifts every row below it. Keep the
			// measured geometry in step with the painted lines so the hit test stays exact.
			const emitted = part?.length ?? 0;
			if (emitted !== rowHeight) {
				heights[index] = emitted;
				totalHeight += emitted - rowHeight;
				rowHeight = emitted;
			}
			for (const line of part ?? []) out.push(line);
			y += rowHeight;
		}
		this.rendered = { width, start, end, totalHeight, leaves, heights };
		if (measured >= BULK_LOAD_ROWS) this.scheduleCollection();
		return out;
	}

	/**
	 * Measuring a long transcript builds and drops every row once. An idle seat allocates nothing
	 * afterwards, so V8 keeps that garbage committed (about 50 MiB for a 50 MB transcript).
	 * ponytail: one full collection after a bulk load. `gc` is exposed to a fresh context only, the
	 * global scope never sees it. `v8.queryObjects` also collects, but its heap walk left about 40 MiB
	 * of fragmented malloc heap. Upgrade path: an idle-GC policy in the launcher (`--expose-gc`).
	 */
	private scheduleCollection(): void {
		if (this.collectTimer) return;
		this.collectTimer = setTimeout(() => {
			this.collectTimer = undefined;
			setFlagsFromString("--expose-gc");
			(runInNewContext("gc") as () => void)();
		}, BULK_LOAD_COLLECT_DELAY_MS);
		this.collectTimer.unref?.();
	}

	private viewportRows(view: ScrollView, totalHeight: number): { top: number; height: number } {
		const height = Math.max(0, view.viewportHeight);
		const maxTop = Math.max(0, totalHeight - height);
		const top = view.isFollowingEnd ? maxTop : Math.min(Math.max(0, view.scrollTop), maxTop);
		return { top, height };
	}
}
