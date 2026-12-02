import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";

describe("factory-scoped cwd", () => {
	it("exposes independent directories during overlapping factory initialization without changing process cwd", async () => {
		const original = process.cwd();
		const root = await mkdtemp(join(tmpdir(), "pi-factory-cwd-"));
		const first = join(root, "one");
		const second = join(root, "two");
		await Promise.all([mkdir(first), mkdir(second)]);
		const observed: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const firstRuntime = createExtensionRuntime();
		const secondRuntime = createExtensionRuntime();
		try {
			const a = loadExtensionFromFactory(
				async (pi) => {
					entered();
					const captured = pi.getCwd?.();
					observed.push(captured ?? "missing");
					await gate;
					expect(pi.getCwd()).toBe(first);
					observed.push(pi.getCwd());
				},
				first,
				createEventBus(),
				firstRuntime,
			);
			await firstEntered;
			const b = loadExtensionFromFactory(
				(pi) => {
					release();
					expect(pi.getCwd()).toBe(second);
					observed.push(pi.getCwd());
				},
				second,
				createEventBus(),
				secondRuntime,
			);
			await Promise.all([a, b]);
			expect(observed).toEqual([first, second, first]);
			expect(process.cwd()).toBe(original);
		} finally {
			release();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("preserves existing invalidation semantics for a captured factory API", async () => {
		const cwd = process.cwd();
		const runtime = createExtensionRuntime();
		let read!: () => string;
		await loadExtensionFromFactory(
			(pi) => {
				read = () => pi.getCwd();
				expect(read()).toBe(cwd);
			},
			cwd,
			createEventBus(),
			runtime,
		);
		runtime.invalidate("fixture invalidation");
		expect(read).toThrow("fixture invalidation");
	});
});
