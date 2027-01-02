import { describe, expect, it } from "vitest";
import { builtInExtensions } from "../src/extensions/index.ts";

const PORTED_BUILTINS = [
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
	"patch",
	"compaction-cap",
	"retry-policy",
	"subagent-task",
	"webfetch",
	"work-discipline",
];

describe("ported built-in extensions registration", () => {
	it("registers all 16 opt-in ported extensions as builtin and replaceable (goal stays SDK opt-in)", () => {
		for (const name of PORTED_BUILTINS) {
			const entry = builtInExtensions.find((e) => typeof e === "object" && e.name === name);
			expect(entry, `missing built-in extension: ${name}`).toBeDefined();
			expect(entry && typeof entry === "object" && "builtin" in entry ? entry.builtin : false).toBe(true);
			expect(entry && typeof entry === "object" && "replaceable" in entry ? entry.replaceable : false).toBe(true);
		}
		expect(builtInExtensions.find((e) => typeof e === "object" && e.name === "goal")).toBeUndefined();
	});

	it("keeps default tools inactive, flags unset, and answers session_before_unload", () => {
		const defaultActiveTools: string[] = [];
		const flagsWithDefault: string[] = [];
		const unloadMissing: string[] = [];
		const runtime = { flagValues: new Map<string, boolean | string>() };

		for (const name of PORTED_BUILTINS) {
			const entry = builtInExtensions.find((e) => typeof e === "object" && e.name === name);
			if (!entry || typeof entry !== "object" || !("factory" in entry)) throw new Error(`bad entry: ${name}`);
			const flags = new Set<string>();
			const events = new Set<string>();
			const pi = {
				registerTool: (def: { name: string; defaultActive?: boolean }) => {
					if (def.defaultActive !== false) defaultActiveTools.push(`${name}:${def.name}`);
				},
				registerFlag: (flagName: string, opts: { default?: boolean | string }) => {
					flags.add(flagName);
					if (opts.default !== undefined) flagsWithDefault.push(`${name}:${flagName}`);
					if (opts.default !== undefined) runtime.flagValues.set(flagName, opts.default);
				},
				getFlag: (flagName: string) => (flags.has(flagName) ? runtime.flagValues.get(flagName) : undefined),
				registerCommand: () => {},
				on: (eventName: string) => {
					events.add(eventName);
				},
				appendEntry: () => {},
				getActiveTools: () => [],
				setActiveTools: () => {},
				getAllTools: () => [],
				getPendingNamespaces: () => [],
				getSettings: () => ({}),
				getCwd: () => process.cwd(),
			};
			(entry.factory as unknown as (api: unknown) => void)(pi);
			if (!events.has("session_before_unload")) unloadMissing.push(name);
		}

		expect(defaultActiveTools).toEqual([]);
		expect(flagsWithDefault).toEqual([]);
		expect(unloadMissing).toEqual([]);
	});
});
