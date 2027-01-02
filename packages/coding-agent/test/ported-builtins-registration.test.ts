import { describe, expect, it } from "vitest";
import { builtInExtensions } from "../src/extensions/index.ts";

describe("ported built-in extensions registration", () => {
	const expected = [
		"todo",
		"background-jobs",
		"auto-format",
		"permissions",
		"http-cassette",
		"lsp",
		"snapshot",
		"home-memory",
		"harness-reflect",
		"harness2",
	];

	it("registers all ported opt-in extensions as builtin and replaceable", () => {
		for (const name of expected) {
			const entry = builtInExtensions.find((e) => e.name === name);
			expect(entry, `missing built-in extension: ${name}`).toBeDefined();
			expect(entry && typeof entry === "object" && "builtin" in entry ? entry.builtin : false).toBe(true);
			expect(entry && typeof entry === "object" && "replaceable" in entry ? entry.replaceable : false).toBe(true);
			expect(entry && typeof entry === "object" && "factory" in entry ? typeof entry.factory : "missing").toBe(
				"function",
			);
		}
	});

	it("leaves default active tools untouched when factories run", () => {
		const activeTools: string[] = [];
		const registeredTools: string[] = [];
		const flagsWithDefault: string[] = [];
		const unloadMissing: string[] = [];
		const runtime = {
			flagValues: new Map<string, boolean | string>(),
		};
		for (const entry of builtInExtensions) {
			if (["codemode", "tool-search", "mcp", "llama.cpp"].includes(entry.name)) continue;
			const flags = new Set<string>();
			const events = new Set<string>();
			// Minimal ExtensionAPI surface sufficient to verify factory registration contract:
			const pi = {
				registerTool: (def: { name: string; defaultActive?: boolean }) => {
					registeredTools.push(def.name);
					expect(def.defaultActive ?? true).toBe(false);
					if (def.defaultActive !== false) activeTools.push(def.name);
				},
				registerFlag: (name: string, opts: { default?: boolean | string }) => {
					flags.add(name);
					if (opts.default !== undefined) flagsWithDefault.push(name);
					if (opts.default !== undefined) runtime.flagValues.set(name, opts.default);
				},
				getFlag: (name: string) => (flags.has(name) ? runtime.flagValues.get(name) : undefined),
				registerCommand: () => {},
				on: (eventName: string) => {
					events.add(eventName);
				},
				appendEntry: () => {},
				getActiveTools: () => [],
				setActiveTools: () => {},
				getCwd: () => process.cwd(),
			};
			if (!entry || typeof entry !== "object" || !("factory" in entry))
				throw new Error("expected object extension entry");
			const factory = entry.factory as unknown as (api: unknown) => void;
			factory(pi);
			if (!events.has("session_before_unload")) unloadMissing.push(entry.name);
		}
		expect(flagsWithDefault).toEqual([]);
		expect(activeTools).toEqual([]);
		// Every tool ported (todowrite, bash_start, job_list, job_output, job_cancel, memory_*, lsp_*) is inactive by default
		expect(registeredTools).toContain("todowrite");
		expect(registeredTools).toContain("bash_start");
		expect(unloadMissing).toEqual([]);
	});
});
