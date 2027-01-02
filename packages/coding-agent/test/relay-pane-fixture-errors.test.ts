import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayPane } from "./suite/fixtures/relay-pane.ts";

describe("relay pane fixture error reporting", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("surfaces pre-exec pty setup failures (openpty error) instead of timing out on a silent blank screen", async () => {
		const dir = mkdtempSync(join(tmpdir(), "relay-pty-fail-"));
		dirs.push(dir);
		writeFileSync(
			join(dir, "sitecustomize.py"),
			[
				"import pty",
				"def _fail_openpty(*a, **k):",
				"    raise OSError(24, 'Too many open files (injected openpty fault)')",
				"pty.openpty = _fail_openpty",
				"",
			].join(String.fromCharCode(10)),
		);
		vi.stubEnv("PYTHONPATH", dir);
		const pane = new RelayPane("/nonexistent-relay", "/tmp/no.sock", "/tmp/no.grant");
		await expect(pane.waitFor("/ commands", 10_000)).rejects.toThrow(/openpty|exitCode=70/);
	}, 30_000);
});
