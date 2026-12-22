import assert from "node:assert";
import { describe, it } from "node:test";
import { truncateToWidth, visibleWidth } from "../src/utils.ts";

const cell = "\x1b[2m🧠\x1b[22m \x1b[32m███\x1b[39m░░░ \x1b[1m 42%\x1b[22m naïve 日本語";

/** Runs `action` and returns how often it segmented text into grapheme clusters. */
function segmentations(action: () => void): number {
	const original = Intl.Segmenter.prototype.segment;
	let count = 0;
	Intl.Segmenter.prototype.segment = function (input: string) {
		count++;
		return original.call(this, input);
	};
	try {
		action();
	} finally {
		Intl.Segmenter.prototype.segment = original;
	}
	return count;
}

describe("truncateToWidth cache", () => {
	it("does not segment the same styled text again", () => {
		const text = `${cell} repeated`;
		const first = truncateToWidth(text, 18, "…");
		let second = "";
		assert.strictEqual(
			segmentations(() => {
				second = truncateToWidth(text, 18, "…");
			}),
			0,
		);
		assert.strictEqual(second, first);
	});

	it("keeps width, ellipsis and padding apart for one text", () => {
		// A prefix that no other call used makes each expected value a first, uncached result.
		const fresh = (width: number, ellipsis: string, pad: boolean, id: number) =>
			truncateToWidth(`\x1b[${30 + (id % 8)}m${cell}`, width, ellipsis, pad).replace(/^\x1b\[\d+m/, "");
		let id = 0;
		for (const width of [30, 12, 5, 30]) {
			for (const ellipsis of ["…", "...", ""]) {
				for (const pad of [false, true]) {
					const result = truncateToWidth(cell, width, ellipsis, pad);
					assert.ok(visibleWidth(result) <= width);
					if (pad) assert.strictEqual(visibleWidth(result), width);
					assert.strictEqual(result, truncateToWidth(cell, width, ellipsis, pad));
					const reference = fresh(width, ellipsis, pad, id++);
					assert.strictEqual(visibleWidth(result), visibleWidth(reference));
				}
			}
		}
	});

	it("stays correct when more texts than the cache holds are used", () => {
		const texts = Array.from({ length: 5000 }, (_, i) => `é${i} ${cell}`);
		const before = texts.map((text) => truncateToWidth(text, 20, "…"));
		assert.deepStrictEqual(
			texts.map((text) => truncateToWidth(text, 20, "…")),
			before,
		);
	});
});
