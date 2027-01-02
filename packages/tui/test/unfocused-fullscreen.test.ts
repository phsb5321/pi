import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const BEGIN_SYNC = "\x1b[?2026h";

class RecordingTerminal extends VirtualTerminal {
	writes: string[] = [];
	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
	get frames(): number {
		return this.writes.filter((data) => data.includes(BEGIN_SYNC)).length;
	}
}

class Line implements Component {
	text = "";
	render(): string[] {
		return [this.text];
	}
	invalidate(): void {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Streams 30 changes, one every 20 ms, and returns how many frames were drawn. */
async function stream(interval: number, focus: string[]) {
	const terminal = new RecordingTerminal(60, 12);
	const tui = new TuiAltScreen(terminal);
	const line = new Line();
	tui.addChild(line);
	tui.setUnfocusedRenderInterval(interval);
	tui.start();
	for (const report of focus) terminal.sendInput(report);
	await sleep(40);
	const before = terminal.frames;
	for (let i = 0; i < 30; i++) {
		line.text = `streamed ${i}`;
		tui.requestRender();
		await sleep(20);
	}
	return { frames: terminal.frames - before, tui, terminal, line };
}

describe("unfocused render interval in fullscreen mode", () => {
	it("slows an unfocused seat down, and only when an interval is configured", async () => {
		const focused = await stream(200, []);
		focused.tui.stop();
		const unfocused = await stream(200, [FOCUS_OUT]);
		unfocused.tui.stop();
		const off = await stream(0, [FOCUS_OUT]);
		off.tui.stop();
		assert.ok(unfocused.frames <= 5, `unfocused seat drew ${unfocused.frames} frames`);
		assert.ok(focused.frames >= unfocused.frames * 2, `focused seat drew ${focused.frames} frames`);
		assert.ok(off.frames >= unfocused.frames * 2, `seat without the setting drew ${off.frames} frames`);
	});

	it("draws at once when focus comes back", async () => {
		const { tui, terminal, line } = await stream(5000, [FOCUS_OUT]);
		assert.strictEqual(tui.isTerminalFocused(), false);
		terminal.writes.length = 0;
		line.text = "the latest line";
		tui.requestRender();
		terminal.sendInput(FOCUS_IN);
		await sleep(0);
		assert.ok(terminal.writes.join("").includes("latest"), "the current text is on screen");
		tui.stop();
	});
});
