/** Unit tests for the opt-in subagent-task extension (only injected mock runners are used). */

import { describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import {
	ConcurrencyLimiter,
	createSubagentTaskExtension,
	formatResultPreview,
	MAX_RESULT_PREVIEW_CHARS,
	TaskStateStore,
} from "../src/extensions/subagent-task/index.ts";

interface RegisteredSetup {
	tools: Map<string, ToolDefinition<any, any, any>>;
	handlers: Map<string, () => Promise<void> | void>;
	flags: string[];
}

function setup(options: Parameters<typeof createSubagentTaskExtension>[0] = {}): RegisteredSetup {
	const tools = new Map<string, ToolDefinition<any, any, any>>();
	const handlers = new Map<string, () => Promise<void> | void>();
	const flags: string[] = [];
	const piMock = {
		registerTool: (t: ToolDefinition<any, any, any>) => {
			tools.set(t.name, t);
		},
		registerFlag: (name: string) => {
			flags.push(name);
		},
		on: (event: string, handler: () => Promise<void> | void) => {
			handlers.set(event, handler);
		},
	};
	createSubagentTaskExtension(options)(piMock as never);
	return { tools, handlers, flags };
}

async function callTool(s: RegisteredSetup, name: string, params: Record<string, unknown>) {
	const tool = s.tools.get(name);
	if (!tool) throw new Error(`Tool not registered: ${name}`);
	return tool.execute(`call_${Math.random()}`, params, undefined, undefined, {} as never);
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
	return res.content.map((c) => c.text ?? "").join("");
}

function deferred<T = string>() {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function flush(ms = 10): Promise<void> {
	await new Promise((r) => setTimeout(r, ms));
}

async function waitForStatus(s: RegisteredSetup, taskId: string, status: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		const res = await callTool(s, "task_status", { taskId });
		if (res.details.status === status) return;
		await flush(10);
	}
	throw new Error(`Timed out waiting for ${taskId} to reach ${status}`);
}

describe("subagent-task — registration & contract", () => {
	it("registers task_run, task_status, task_list, task_cancel all with defaultActive: false", () => {
		const s = setup({ runner: async () => "ok" });
		for (const name of ["task_run", "task_status", "task_list", "task_cancel"]) {
			const tool = s.tools.get(name);
			expect(tool).toBeDefined();
			expect(tool?.defaultActive).toBe(false);
		}
		expect(s.flags).toContain("subagent-task");
	});

	it("exports default factory function and pure helpers", async () => {
		const mod = await import("../src/extensions/subagent-task/index.ts");
		expect(typeof mod.default).toBe("function");
		expect(typeof mod.createSubagentTaskExtension).toBe("function");
	});

	it("returns a clean tool error when no runner is injected (never spawns anything)", async () => {
		const s = setup();
		const res = await callTool(s, "task_run", { prompt: "hello" });
		expect(res.isError).toBe(true);
		expect(textOf(res)).toMatch(/runner/);
		expect(textOf(res)).toMatch(/subagent-task/);
	});

	it("pure helpers: TaskStateStore, ConcurrencyLimiter, formatResultPreview", async () => {
		const store = new TaskStateStore();
		const a = store.create({ prompt: "p1", description: "first" });
		store.create({ prompt: "p2", description: "second" });
		expect(store.list(1)[0].description).toBe("second");
		expect(store.get(a.taskId)?.status).toBe("running");
		expect(store.get("nope")).toBeUndefined();

		expect(formatResultPreview("abc", 10)).toBe("abc");
		expect(formatResultPreview("x".repeat(100), 20)).toHaveLength(20);

		const limiter = new ConcurrencyLimiter(1, 1);
		const r1 = await limiter.acquire();
		let secondAcquired = false;
		const p2 = limiter.acquire().then((rel) => {
			secondAcquired = true;
			return rel;
		});
		await expect(limiter.acquire()).rejects.toThrow(/queue is full/i);
		expect(limiter.pendingCount).toBe(1);
		r1();
		const r2 = await p2;
		expect(secondAcquired).toBe(true);
		r2();
		expect(limiter.activeCount).toBe(0);
	});
});

describe("subagent-task — task_run sync & async", () => {
	it("sync success returns runner text, passes description/signal/maxTurns", async () => {
		const runner = vi.fn(
			async (input: { prompt: string; description: string; signal: AbortSignal; maxTurns: number }) => {
				expect(input.prompt).toBe("summarize file");
				expect(input.description).toBe("Summarize");
				expect(input.signal).toBeInstanceOf(AbortSignal);
				expect(input.maxTurns).toBe(12);
				return "SUB_RESULT_OK";
			},
		);
		const s = setup({ runner, maxTurns: 12 });
		const res = await callTool(s, "task_run", { prompt: "summarize file", description: "Summarize" });
		expect(res.isError).toBeFalsy();
		expect(textOf(res)).toBe("SUB_RESULT_OK");
		expect(res.details.status).toBe("completed");
		expect(runner).toHaveBeenCalledOnce();
	});

	it("async: true returns { taskId, status: 'running' } immediately then completes", async () => {
		const gate = deferred<string>();
		const s = setup({ runner: () => gate.promise });
		const res = await callTool(s, "task_run", { prompt: "work", async: true });
		const body = JSON.parse(textOf(res));
		expect(body.status).toBe("running");
		expect(body.taskId).toMatch(/^task_/);
		expect(res.details).toEqual({ taskId: body.taskId, status: "running" });

		gate.resolve("async done text");
		await waitForStatus(s, body.taskId, "completed");
		const status = await callTool(s, "task_status", { taskId: body.taskId });
		expect(status.details.status).toBe("completed");
		expect(textOf(status)).toContain("async done text");
		expect(typeof status.details.durationMs).toBe("number");
	});

	it("default description falls back to truncated prompt", async () => {
		const s = setup({ runner: async () => "ok" });
		await callTool(s, "task_run", { prompt: "p".repeat(200) });
		const list = await callTool(s, "task_list", {});
		expect(list.details.tasks[0].description).toHaveLength(80);
	});
});

describe("subagent-task — status, list, errors", () => {
	it("task_status and task_list lookup fields and limit", async () => {
		const s = setup({ runner: async () => "done" });
		for (let i = 0; i < 25; i++) {
			await callTool(s, "task_run", { prompt: `job ${i}`, description: `desc ${i}` });
		}
		const list = await callTool(s, "task_list", {});
		expect(list.details.tasks).toHaveLength(20);
		expect(list.details.tasks[0].description).toBe("desc 24");
		for (const key of ["taskId", "status", "description", "startedAt", "durationMs"]) {
			expect(list.details.tasks[0]).toHaveProperty(key);
		}
		const limited = await callTool(s, "task_list", { limit: 3 });
		expect(limited.details.tasks).toHaveLength(3);
	});

	it("missing/unknown taskId returns error for task_status and task_cancel", async () => {
		const s = setup({ runner: async () => "ok" });
		for (const name of ["task_status", "task_cancel"]) {
			const missing = await callTool(s, name, {});
			expect(missing.isError).toBe(true);
			const unknown = await callTool(s, name, { taskId: "task_missing_999" });
			expect(unknown.isError).toBe(true);
			expect(textOf(unknown)).toMatch(/taskId/i);
		}
	});

	it("result preview is capped at 16,000 chars", async () => {
		const s = setup({ runner: async () => "z".repeat(25_000) });
		await callTool(s, "task_run", { prompt: "big" });
		const list = await callTool(s, "task_list", { limit: 1 });
		const taskId = list.details.tasks[0].taskId;
		const status = await callTool(s, "task_status", { taskId });
		expect(status.details.resultPreview).toHaveLength(MAX_RESULT_PREVIEW_CHARS);
		expect(MAX_RESULT_PREVIEW_CHARS).toBe(16_000);
	});
});

describe("subagent-task — concurrency, queue, timeout, cancel, failures", () => {
	it("enforces concurrency limit of 3 and queues excess FIFO", async () => {
		let active = 0;
		let maxActive = 0;
		const gates: Array<ReturnType<typeof deferred<string>>> = [];
		const startedOrder: string[] = [];
		const runner = vi.fn(({ prompt }: { prompt: string }) => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			startedOrder.push(prompt);
			const d = deferred<string>();
			gates.push(d);
			return d.promise.finally(() => {
				active -= 1;
			});
		});
		const s = setup({ runner });
		const calls = Array.from({ length: 6 }, (_, i) => callTool(s, "task_run", { prompt: `p${i}`, async: true }));
		const ids: string[] = [];
		for (const c of calls) {
			ids.push(JSON.parse(textOf(await c)).taskId);
		}
		await flush(20);
		expect(runner).toHaveBeenCalledTimes(3);
		expect(maxActive).toBe(3);

		// Complete in reverse to verify FIFO queue handoff of first queued task
		gates[0].resolve("done0");
		await flush(20);
		expect(maxActive).toBeLessThanOrEqual(3);
		expect(startedOrder).toEqual(["p0", "p1", "p2", "p3"]);
		for (const id of ids) {
			// Keep resolving any newly started runner gates until all tasks settle.
			const resolveLoop = setInterval(() => {
				for (const g of gates) g.resolve("done");
			}, 5);
			try {
				await waitForStatus(s, id, "completed");
			} finally {
				clearInterval(resolveLoop);
			}
		}
		expect(maxActive).toBeLessThanOrEqual(3);
	});

	it("returns a clean queue-full error beyond maxQueue", async () => {
		const gates: Array<ReturnType<typeof deferred<string>>> = [];
		const runner = () => {
			const d = deferred<string>();
			gates.push(d);
			return d.promise;
		};
		const s = setup({ runner, maxConcurrent: 1, maxQueue: 2 });
		const r1 = await callTool(s, "task_run", { prompt: "run", async: true });
		const r2 = await callTool(s, "task_run", { prompt: "q1", async: true });
		const r3 = await callTool(s, "task_run", { prompt: "q2", async: true });
		const overflow = await callTool(s, "task_run", { prompt: "overflow" });
		expect(overflow.isError).toBe(true);
		expect(textOf(overflow)).toMatch(/queue is full/i);

		for (const id of [r1, r2, r3].map((r) => r.details.taskId)) {
			const st = await callTool(s, "task_status", { taskId: id });
			expect(st.details.status).toBe("running");
		}
		for (const g of gates) g.resolve("ok");
		await flush(30);
	});

	it("enforces timeoutMs with a short timeout and aborts signal", async () => {
		let observedAbort = false;
		const runner = ({ signal }: { signal: AbortSignal }) =>
			new Promise<string>((resolve) => {
				signal.addEventListener("abort", () => {
					observedAbort = true;
				});
				setTimeout(() => resolve("too late"), 5000);
			});
		const s = setup({ runner, timeoutMs: 40 });
		const res = await callTool(s, "task_run", { prompt: "slow" });
		expect(res.isError).toBe(true);
		expect(res.details.status).toBe("failed");
		expect(textOf(res)).toMatch(/timed out/i);
		expect(observedAbort).toBe(true);
	});

	it("task_cancel aborts AbortSignal on running mock runner and marks cancelled", async () => {
		let sawAbort = false;
		let capturedSignal: AbortSignal | undefined;
		const runner = ({ signal }: { signal: AbortSignal }) =>
			new Promise<string>((_resolve, reject) => {
				capturedSignal = signal;
				signal.addEventListener("abort", () => {
					sawAbort = true;
					reject(new Error("aborted by signal"));
				});
			});
		const s = setup({ runner });
		const started = await callTool(s, "task_run", { prompt: "long job", async: true });
		const taskId = started.details.taskId;
		await flush(10);
		expect(capturedSignal?.aborted).toBe(false);

		const cancel = await callTool(s, "task_cancel", { taskId });
		expect(cancel.isError).toBeFalsy();
		expect(sawAbort).toBe(true);
		expect(capturedSignal?.aborted).toBe(true);

		const status = await callTool(s, "task_status", { taskId });
		expect(status.details.status).toBe("cancelled");
	});

	it("runner rejection marks task failed with error message", async () => {
		const s = setup({
			runner: async () => {
				throw new Error("boom failure");
			},
		});
		const res = await callTool(s, "task_run", { prompt: "fail me" });
		expect(res.isError).toBe(true);
		expect(res.details.status).toBe("failed");
		const list = await callTool(s, "task_list", {});
		const status = await callTool(s, "task_status", { taskId: list.details.tasks[0].taskId });
		expect(status.details.status).toBe("failed");
		expect(textOf(status)).toContain("boom failure");
	});

	it("session_shutdown cancels running tasks", async () => {
		const s = setup({
			runner: ({ signal }: { signal: AbortSignal }) =>
				new Promise<string>(() => {
					signal.addEventListener("abort", () => {});
				}),
		});
		const started = await callTool(s, "task_run", { prompt: "bg", async: true });
		await s.handlers.get("session_shutdown")?.();
		const status = await callTool(s, "task_status", { taskId: started.details.taskId });
		expect(status.details.status).toBe("cancelled");
	});
});

describe("subagent-task — extra edge cases", () => {
	it("task_list on an empty store returns an empty task list", async () => {
		const s = setup({ runner: async () => "ok" });
		const list = await callTool(s, "task_list", {});
		expect(list.details.tasks).toEqual([]);
		expect(textOf(list)).toMatch(/No subagent tasks/);
	});

	it("cancelling a queued task prevents its runner from ever starting", async () => {
		const started: string[] = [];
		const gates: Array<ReturnType<typeof deferred<string>>> = [];
		const runner = ({ prompt }: { prompt: string }) => {
			started.push(prompt);
			const d = deferred<string>();
			gates.push(d);
			return d.promise;
		};
		const s = setup({ runner, maxConcurrent: 1, maxQueue: 4 });
		await callTool(s, "task_run", { prompt: "active", async: true });
		const queued = await callTool(s, "task_run", { prompt: "queued", async: true });
		await flush(10);
		expect(started).toEqual(["active"]);
		await callTool(s, "task_cancel", { taskId: queued.details.taskId });
		gates[0].resolve("first finished");
		await flush(30);
		expect(started).toEqual(["active"]);
		const st = await callTool(s, "task_status", { taskId: queued.details.taskId });
		expect(st.details.status).toBe("cancelled");
	});

	it("custom maxConcurrent: 2 caps simultaneous active runners at 2", async () => {
		let active = 0;
		let peak = 0;
		const runner = async () => {
			active += 1;
			peak = Math.max(peak, active);
			await flush(20);
			active -= 1;
			return "ok";
		};
		const s = setup({ runner, maxConcurrent: 2 });
		await Promise.all([
			callTool(s, "task_run", { prompt: "1" }),
			callTool(s, "task_run", { prompt: "2" }),
			callTool(s, "task_run", { prompt: "3" }),
			callTool(s, "task_run", { prompt: "4" }),
		]);
		expect(peak).toBe(2);
	});

	it("cancel on an already completed task is idempotent and keeps completed status", async () => {
		const s = setup({ runner: async () => "done" });
		await callTool(s, "task_run", { prompt: "quick" });
		const list = await callTool(s, "task_list", {});
		const id = list.details.tasks[0].taskId;
		const cancel = await callTool(s, "task_cancel", { taskId: id });
		expect(cancel.isError).toBeFalsy();
		expect(cancel.details.status).toBe("completed");
	});
});
