import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import {
	applyLedgerAction,
	createLedger,
	createTaskLedgerExtension,
	formatLedgerMarkdown,
	type LedgerAction,
	summarizeLedger,
	type TaskLedger,
} from "../src/extensions/task-ledger/index.ts";

let clock = 1000;
function act(ledger: TaskLedger, partial: Partial<LedgerAction> & { type: LedgerAction["type"] }): TaskLedger {
	clock += 10;
	return applyLedgerAction(ledger, { now: clock, ...partial } as LedgerAction);
}

function seeded(): TaskLedger {
	return act(createLedger(), { type: "add", id: "a", title: "Alpha" });
}

describe("task-ledger pure reducer", () => {
	it("creates an empty ledger", () => {
		expect(createLedger()).toEqual({ tasks: [] });
	});

	it("adds a todo task with injected timestamps", () => {
		const l = applyLedgerAction(createLedger(), { type: "add", id: "t1", title: "One", now: 42 });
		expect(l.tasks[0]).toEqual({ id: "t1", title: "One", status: "todo", createdAt: 42, updatedAt: 42 });
	});

	it("does not mutate the input ledger on add", () => {
		const l0 = createLedger();
		act(l0, { type: "add", id: "x", title: "X" });
		expect(l0.tasks).toHaveLength(0);
	});

	it("trims id and title on add", () => {
		const l = applyLedgerAction(createLedger(), { type: "add", id: "  k ", title: " Hi ", now: 1 });
		expect(l.tasks[0].id).toBe("k");
		expect(l.tasks[0].title).toBe("Hi");
	});

	it("rejects duplicate open ids", () => {
		expect(() => act(seeded(), { type: "add", id: "a", title: "Again" })).toThrow(/Duplicate/);
	});

	it("rejects empty id or blank title", () => {
		expect(() => act(createLedger(), { type: "add", id: "  ", title: "T" })).toThrow(/id/);
		expect(() => act(createLedger(), { type: "add", id: "ok", title: "   " })).toThrow(/title/);
	});

	it("starts a todo task into doing and updates updatedAt only", () => {
		const l0 = seeded();
		const l1 = act(l0, { type: "start", id: "a" });
		expect(l1.tasks[0].status).toBe("doing");
		expect(l1.tasks[0].createdAt).toBe(l0.tasks[0].createdAt);
		expect(l1.tasks[0].updatedAt).toBeGreaterThan(l0.tasks[0].updatedAt);
	});

	it("completes a todo task directly", () => {
		expect(act(seeded(), { type: "complete", id: "a" }).tasks[0].status).toBe("done");
	});

	it("completes a doing task", () => {
		const l = act(act(seeded(), { type: "start", id: "a" }), { type: "complete", id: "a" });
		expect(l.tasks[0].status).toBe("done");
	});

	it("reopens a done task back to todo", () => {
		const l = act(act(seeded(), { type: "complete", id: "a" }), { type: "reopen", id: "a" });
		expect(l.tasks[0].status).toBe("todo");
	});

	it("rejects starting a task that is already doing", () => {
		const l = act(seeded(), { type: "start", id: "a" });
		expect(() => act(l, { type: "start", id: "a" })).toThrow(/Cannot start/);
	});

	it("rejects starting a done task without reopening", () => {
		const l = act(seeded(), { type: "complete", id: "a" });
		expect(() => act(l, { type: "start", id: "a" })).toThrow(/Cannot start/);
	});

	it("rejects completing an already done task", () => {
		const l = act(seeded(), { type: "complete", id: "a" });
		expect(() => act(l, { type: "complete", id: "a" })).toThrow(/Cannot complete/);
	});

	it("rejects reopening a non-done task", () => {
		expect(() => act(seeded(), { type: "reopen", id: "a" })).toThrow(/Cannot reopen/);
	});

	it("rejects completing a nonexistent id", () => {
		expect(() => act(createLedger(), { type: "complete", id: "ghost" })).toThrow(/not found/i);
	});

	it("rejects start, reopen, and remove for nonexistent ids", () => {
		const empty = createLedger();
		for (const type of ["start", "reopen", "remove"] as const) {
			expect(() => act(empty, { type, id: "nope" })).toThrow(/not found/i);
		}
	});

	it("removes an existing task", () => {
		const l = act(act(seeded(), { type: "add", id: "b", title: "Beta" }), { type: "remove", id: "a" });
		expect(l.tasks.map((t) => t.id)).toEqual(["b"]);
	});

	it("allows reusing an id after removal", () => {
		const l = act(act(seeded(), { type: "remove", id: "a" }), { type: "add", id: "a", title: "New" });
		expect(l.tasks).toHaveLength(1);
		expect(l.tasks[0].title).toBe("New");
	});

	it("clears all tasks", () => {
		expect(act(seeded(), { type: "clear" })).toEqual({ tasks: [] });
	});

	it("preserves task order across transitions", () => {
		expect(buildThreeTasks().tasks.map((t) => t.id)).toEqual(["a", "b", "c"]);
	});
});

function buildThreeTasks(): TaskLedger {
	const withB = act(seeded(), { type: "add", id: "b", title: "Beta" });
	const withC = act(withB, { type: "add", id: "c", title: "Gamma" });
	return act(withC, { type: "start", id: "b" });
}

describe("summary, formatting and persistence round-trip", () => {
	function mixedLedger(): TaskLedger {
		return act(buildThreeTasks(), { type: "complete", id: "c" });
	}

	it("summarizes counts by status", () => {
		expect(summarizeLedger(mixedLedger())).toEqual({ total: 3, todo: 1, doing: 1, done: 1 });
	});

	it("summarizes an empty ledger as zeros", () => {
		expect(summarizeLedger(createLedger())).toEqual({ total: 0, todo: 0, doing: 0, done: 0 });
	});

	it("formats markdown with status checkboxes and ids", () => {
		const md = formatLedgerMarkdown(mixedLedger());
		expect(md).toContain("1/3 done");
		expect(md).toContain("- [ ] `a` Alpha");
		expect(md).toContain("- [~] `b` Beta");
		expect(md).toContain("- [x] `c` Gamma");
	});

	it("formats empty ledger markdown cleanly", () => {
		expect(formatLedgerMarkdown(createLedger())).toContain("_No tasks._");
	});

	it("round-trips through JSON persistence without loss", () => {
		const original = mixedLedger();
		const restored = JSON.parse(JSON.stringify(original)) as TaskLedger;
		expect(restored).toEqual(original);
		expect(() => act(restored, { type: "complete", id: "a" })).not.toThrow();
	});

	it("persists via pi.appendEntry and gates tool on flag", async () => {
		const appended: unknown[] = [];
		let toolDef: { execute: (...args: never[]) => Promise<{ content: { text: string }[] }> } | undefined;
		const flags: string[] = [];
		const events: string[] = [];
		const pi = {
			registerFlag: (name: string) => flags.push(name),
			getFlag: () => true,
			on: (event: string) => events.push(event),
			appendEntry: (type: string, data: unknown) => appended.push([type, data]),
			registerTool: (def: typeof toolDef) => {
				toolDef = def;
			},
		} as unknown as ExtensionAPI;
		createTaskLedgerExtension()(pi);
		expect(flags).toEqual(["task-ledger"]);
		expect(events).toContain("session_before_unload");
		const result = await toolDef!.execute("tc1" as never, { action: "add", id: "x", title: "X" } as never);
		expect(appended).toHaveLength(1);
		expect(result.content[0].text).toContain("`x` X");
	});
});
