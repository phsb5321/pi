/**
 * RS8-A item 4 through the real `pi shared-host scratch-report` command: it lists the roots of a scratch parent, reads without changing anything and
 * refuses an absent parent.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ScratchReport } from "../../src/modes/shared-host/scratch-report.ts";
import { CLI, makeRoot, makeSeat, NODE } from "./fixtures/shared-pilot-fixture.ts";

describe("pi shared-host scratch-report", () => {
	it("resumes a real CLI report across root batches and past the old 20000-entry cutoff", () => {
		const root = makeRoot();
		try {
			const seat = makeSeat(root, "a");
			const parent = join(root, "scratch");
			fs.mkdirSync(parent, { mode: 0o700 });
			const names = Array.from({ length: 66 }, (_, i) => `seat-${i}`);
			for (const name of names) fs.mkdirSync(join(parent, name));
			for (let i = 0; i < 20_001; i++) fs.writeFileSync(join(parent, names[0], `file-${i}`), "");
			const invoke = (cursor?: string) => {
				const args = [
					"shared-host",
					"scratch-report",
					"--scratch-dir",
					parent,
					"--json",
					...(cursor ? ["--cursor", "-"] : []),
				];
				const proc = spawnSync(NODE, [CLI, ...args], {
					env: seat.env({}),
					encoding: "utf8",
					input: cursor,
					timeout: 30_000,
				});
				expect(proc.status, proc.stderr).toBe(0);
				return JSON.parse(proc.stdout) as ScratchReport;
			};
			const seen: ScratchReport["roots"] = [];
			let page = invoke();
			expect(page.nextCursor).toBeTruthy();
			for (let i = 0; i < 6; i++) {
				seen.push(...page.roots);
				if (!page.nextCursor) break;
				page = invoke(page.nextCursor);
			}
			expect(page.complete).toBe(true);
			expect(seen.map((row) => row.name).sort()).toEqual(names.sort());
			expect(seen.find((row) => row.name === "seat-0")?.entries).toBe(20_001);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("lists the roots of a scratch parent, reads without changing a byte, and refuses an absent parent", () => {
		const root = makeRoot();
		try {
			const seat = makeSeat(root, "a");
			const parent = join(root, "scratch");
			fs.mkdirSync(parent, { mode: 0o700 });
			const seatRoot = join(parent, "seat-x-0123456789abcdef");
			fs.mkdirSync(seatRoot, { mode: 0o700 });
			fs.writeFileSync(join(seatRoot, "out.txt"), "y".repeat(5000));
			fs.writeFileSync(
				join(parent, "ledger.jsonl"),
				`${JSON.stringify({ state: "created", root: seatRoot, dev: 1, ino: 2, at: "2026-12-13T00:00:00Z" })}\n`,
				{ mode: 0o600 },
			);
			const listing = () =>
				fs.readdirSync(seatRoot).join(",") +
				fs.readFileSync(join(parent, "ledger.jsonl"), "utf8") +
				fs.statSync(join(seatRoot, "out.txt")).mtimeMs;
			const before = listing();
			const text = spawnSync(NODE, [CLI, "shared-host", "scratch-report", "--scratch-dir", parent], {
				env: seat.env({}),
				encoding: "utf8",
				timeout: 30_000,
			});
			expect(text.status).toBe(0);
			expect(text.stdout).toContain("seat-x-0123456789abcdef  ledger=created  owner=no-record");
			expect(text.stdout).toContain("nothing was created, changed or deleted");
			const json = spawnSync(NODE, [CLI, "shared-host", "scratch-report", "--scratch-dir", parent, "--json"], {
				env: seat.env({}),
				encoding: "utf8",
				timeout: 30_000,
			});
			expect(JSON.parse(json.stdout).totals.roots).toBe(1);
			expect(listing()).toBe(before);
			expect(fs.existsSync(seatRoot)).toBe(true); // nothing deleted
			const absent = spawnSync(NODE, [CLI, "shared-host", "scratch-report", "--scratch-dir", join(root, "absent")], {
				env: seat.env({}),
				encoding: "utf8",
				timeout: 30_000,
			});
			expect(absent.status).toBe(64);
			expect(fs.existsSync(join(root, "absent"))).toBe(false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
