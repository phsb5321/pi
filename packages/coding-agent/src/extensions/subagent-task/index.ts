/**
 * OpenCode-inspired opt-in subagent task tools: task_run, task_status, task_list, task_cancel.
 *
 * Requires programmatic host wiring via `options.runner` (e.g. a host `--subagent-task` integration).
 * Without an injected runner, `task_run` returns a clear tool error and never spawns uncontrolled processes.
 */

import type { TextContent } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import type { ExtensionFactory } from "../../core/extensions/types.ts";

export const DEFAULT_MAX_CONCURRENT = 3;
export const DEFAULT_MAX_QUEUE = 32;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_TURNS = 30;
export const MAX_RESULT_PREVIEW_CHARS = 16_000;
export const DEFAULT_LIST_LIMIT = 20;

export type SubagentTaskStatus = "running" | "completed" | "failed" | "cancelled";

export interface SubagentRunnerInput {
	prompt: string;
	description: string;
	signal: AbortSignal;
	maxTurns: number;
}

export type SubagentRunner = (input: SubagentRunnerInput) => Promise<string>;

export interface SubagentTaskInfo {
	taskId: string;
	status: SubagentTaskStatus;
	description: string;
	prompt: string;
	agent?: string;
	startedAt: number;
	endedAt?: number;
	durationMs: number;
	result?: string;
	error?: string;
}

export interface SubagentTaskOptions {
	runner?: SubagentRunner;
	maxConcurrent?: number;
	maxQueue?: number;
	timeoutMs?: number;
	maxTurns?: number;
	maxResultChars?: number;
	store?: TaskStateStore;
}

let taskCounter = 0;

function nextTaskId(): string {
	taskCounter += 1;
	return `task_${Date.now()}_${taskCounter}`;
}

/** Pure in-memory task state store. */
export class TaskStateStore {
	private readonly tasks = new Map<string, SubagentTaskInfo>();
	private readonly order: string[] = [];

	create(input: { prompt: string; description: string; agent?: string }): SubagentTaskInfo {
		const info: SubagentTaskInfo = {
			taskId: nextTaskId(),
			status: "running",
			description: input.description,
			prompt: input.prompt,
			...(input.agent !== undefined ? { agent: input.agent } : {}),
			startedAt: Date.now(),
			durationMs: 0,
		};
		this.tasks.set(info.taskId, info);
		this.order.push(info.taskId);
		return { ...info };
	}

	get(taskId: string): SubagentTaskInfo | undefined {
		const info = this.tasks.get(taskId);
		return info ? { ...info } : undefined;
	}

	update(
		taskId: string,
		patch: Partial<Pick<SubagentTaskInfo, "status" | "endedAt" | "durationMs" | "result" | "error">>,
	): SubagentTaskInfo {
		const info = this.tasks.get(taskId);
		if (!info) {
			throw new Error(`Unknown taskId: ${taskId}`);
		}
		Object.assign(info, patch);
		return { ...info };
	}

	/** Most recent tasks first. */
	list(limit: number = DEFAULT_LIST_LIMIT): SubagentTaskInfo[] {
		const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIST_LIMIT;
		const out: SubagentTaskInfo[] = [];
		for (let i = this.order.length - 1; i >= 0 && out.length < safeLimit; i--) {
			const info = this.tasks.get(this.order[i]);
			if (info) out.push({ ...info });
		}
		return out;
	}

	/** Mark every non-settled task cancelled (used on session shutdown). */
	cancelAll(): void {
		const now = Date.now();
		for (const info of this.tasks.values()) {
			if (info.status === "running") {
				info.status = "cancelled";
				info.endedAt = now;
				info.durationMs = now - info.startedAt;
			}
		}
	}
}

/**
 * FIFO concurrency limiter. Up to `maxConcurrent` slots may be held at once;
 * excess callers queue FIFO up to `maxQueue`, beyond which acquire() rejects.
 */
export class ConcurrencyLimiter {
	readonly maxConcurrent: number;
	readonly maxQueue: number;
	private active = 0;
	private readonly queue: Array<{
		resolve: (release: () => void) => void;
		reject: (err: Error) => void;
		signal?: AbortSignal;
		onAbort?: () => void;
	}> = [];

	constructor(maxConcurrent: number = DEFAULT_MAX_CONCURRENT, maxQueue: number = DEFAULT_MAX_QUEUE) {
		if (maxConcurrent < 1 || maxQueue < 0) {
			throw new Error("maxConcurrent must be >= 1 and maxQueue must be >= 0");
		}
		this.maxConcurrent = maxConcurrent;
		this.maxQueue = maxQueue;
	}

	get activeCount(): number {
		return this.active;
	}

	get pendingCount(): number {
		return this.queue.length;
	}

	acquire(signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) {
			return Promise.reject(new Error("Task cancelled before execution"));
		}
		if (this.active < this.maxConcurrent) {
			this.active += 1;
			return Promise.resolve(this.makeRelease());
		}
		if (this.queue.length >= this.maxQueue) {
			return Promise.reject(new Error(`Subagent task queue is full (maxQueue=${this.maxQueue}); try again later.`));
		}
		return new Promise<() => void>((resolve, reject) => {
			const entry: {
				resolve: (release: () => void) => void;
				reject: (err: Error) => void;
				signal?: AbortSignal;
				onAbort?: () => void;
			} = { resolve, reject, ...(signal ? { signal } : {}) };
			if (signal) {
				entry.onAbort = () => {
					const idx = this.queue.indexOf(entry);
					if (idx !== -1) this.queue.splice(idx, 1);
					reject(new Error("Task cancelled while queued"));
				};
				signal.addEventListener("abort", entry.onAbort, { once: true });
			}
			this.queue.push(entry);
		});
	}

	private makeRelease(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			while (this.queue.length > 0) {
				const next = this.queue.shift()!;
				next.signal?.removeEventListener("abort", next.onAbort!);
				if (next.signal?.aborted) continue;
				// Hand the slot directly to the next waiter (active count unchanged).
				next.resolve(this.makeRelease());
				return;
			}
			this.active -= 1;
		};
	}
}

/** Cap a result string to a preview of at most `maxChars` characters. */
export function formatResultPreview(text: string, maxChars: number = MAX_RESULT_PREVIEW_CHARS): string {
	if (text.length <= maxChars) return text;
	return text.slice(0, maxChars);
}

export function formatTaskStatus(info: SubagentTaskInfo, maxChars: number = MAX_RESULT_PREVIEW_CHARS): string {
	const lines = [
		`taskId: ${info.taskId}`,
		`status: ${info.status}`,
		`durationMs: ${info.durationMs}`,
		`description: ${info.description}`,
	];
	if (info.error) lines.push(`error: ${info.error}`);
	const body = info.error ?? info.result ?? "";
	lines.push("", formatResultPreview(body, maxChars));
	return lines.join("\n");
}

export function formatTaskList(
	infos: ReadonlyArray<Pick<SubagentTaskInfo, "taskId" | "status" | "durationMs" | "startedAt" | "description">>,
): string {
	if (infos.length === 0) return "No subagent tasks.";
	return infos
		.map((t) => `${t.taskId} | ${t.status} | ${t.durationMs}ms | startedAt=${t.startedAt} | ${t.description}`)
		.join("\n");
}

function text(t: string): TextContent {
	return { type: "text", text: t };
}

const MISSING_RUNNER_ERROR =
	"subagent-task is not configured with a runner. It requires a configured runner in createSubagentTaskExtension({ runner }) or the --subagent-task flag with programmatic host wiring.";

const TaskRunParams = Type.Object({
	prompt: Type.String({ description: "Prompt for the subagent" }),
	description: Type.Optional(Type.String({ description: "Short description of the task" })),
	agent: Type.Optional(Type.String({ description: "Optional agent profile/name hint for the host runner" })),
	async: Type.Optional(Type.Boolean({ description: "Return immediately with taskId instead of awaiting completion" })),
});
type TaskRunParams = Static<typeof TaskRunParams>;

const TaskStatusParams = Type.Object({
	taskId: Type.String({ description: "Task ID returned by task_run" }),
});
type TaskStatusParams = Static<typeof TaskStatusParams>;

const TaskListParams = Type.Object({
	limit: Type.Optional(Type.Number({ description: "Maximum number of recent tasks to return (default 20)" })),
});
type TaskListParams = Static<typeof TaskListParams>;

const TaskCancelParams = Type.Object({
	taskId: Type.String({ description: "Task ID to cancel" }),
});
type TaskCancelParams = Static<typeof TaskCancelParams>;

interface RunningEntry {
	controller: AbortController;
	settled: boolean;
	cancelled: boolean;
}

export function createSubagentTaskExtension(options: SubagentTaskOptions = {}): ExtensionFactory {
	const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
	const maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
	const maxResultChars = options.maxResultChars ?? MAX_RESULT_PREVIEW_CHARS;

	return (pi) => {
		pi.registerFlag("subagent-task", {
			description:
				"Enable subagent task tools (task_run, task_status, task_list, task_cancel) with host runner wiring",
			type: "boolean",
		});

		const store = options.store ?? new TaskStateStore();
		const limiter = new ConcurrencyLimiter(maxConcurrent, maxQueue);
		const running = new Map<string, RunningEntry>();

		const settle = (
			taskId: string,
			entry: RunningEntry,
			patch: Partial<Pick<SubagentTaskInfo, "status" | "result" | "error">>,
		): SubagentTaskInfo => {
			if (entry.settled) return store.get(taskId)!;
			entry.settled = true;
			const now = Date.now();
			const startedAt = store.get(taskId)?.startedAt ?? now;
			return store.update(taskId, { ...patch, endedAt: now, durationMs: now - startedAt });
		};

		const executeTask = async (
			taskId: string,
			entry: RunningEntry,
			prompt: string,
			description: string,
		): Promise<SubagentTaskInfo> => {
			let release: (() => void) | undefined;
			try {
				release = await limiter.acquire(entry.controller.signal);
			} catch (err) {
				if (entry.cancelled || entry.controller.signal.aborted) {
					return settle(taskId, entry, { status: "cancelled", error: "Cancelled" });
				}
				return settle(taskId, entry, { status: "failed", error: err instanceof Error ? err.message : String(err) });
			}

			if (entry.settled || entry.cancelled || entry.controller.signal.aborted) {
				release();
				return settle(taskId, entry, { status: "cancelled", error: "Cancelled" });
			}

			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const runnerPromise = options.runner!({
					prompt,
					description,
					signal: entry.controller.signal,
					maxTurns,
				});
				// Prevent unhandled rejections if the timeout wins the race.
				runnerPromise.catch(() => {});
				const timeoutPromise = new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						entry.controller.abort();
						reject(new Error(`Subagent task timed out after ${timeoutMs}ms`));
					}, timeoutMs);
				});
				const result = await Promise.race([runnerPromise, timeoutPromise]);
				if (entry.cancelled || entry.controller.signal.aborted) {
					return settle(taskId, entry, { status: "cancelled", error: "Cancelled" });
				}
				return settle(taskId, entry, { status: "completed", result });
			} catch (err) {
				if (entry.cancelled) {
					return settle(taskId, entry, { status: "cancelled", error: "Cancelled" });
				}
				return settle(taskId, entry, {
					status: "failed",
					error: err instanceof Error ? err.message : String(err),
				});
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				release();
				running.delete(taskId);
			}
		};

		pi.registerTool<typeof TaskRunParams, Record<string, unknown>>({
			name: "task_run",
			label: "Run subagent task",
			description:
				"Run a subagent task with the host-configured runner. Pass async: true to return a taskId immediately, or omit to await the result.",
			parameters: TaskRunParams,
			defaultActive: false,
			execute: async (_id: string, params: TaskRunParams) => {
				if (!options.runner) {
					return {
						content: [text(MISSING_RUNNER_ERROR)],
						isError: true,
						details: { status: "error", error: MISSING_RUNNER_ERROR },
					};
				}
				if (limiter.activeCount >= limiter.maxConcurrent && limiter.pendingCount >= limiter.maxQueue) {
					const msg = `Subagent task queue is full (maxQueue=${limiter.maxQueue}); try again later.`;
					return { content: [text(msg)], isError: true, details: { status: "queue_full", error: msg } };
				}
				const description = params.description?.trim() || params.prompt.slice(0, 80) || "subagent task";
				const info = store.create({
					prompt: params.prompt,
					description,
					...(params.agent !== undefined ? { agent: params.agent } : {}),
				});
				const entry: RunningEntry = { controller: new AbortController(), settled: false, cancelled: false };
				running.set(info.taskId, entry);
				const promise = executeTask(info.taskId, entry, params.prompt, description);

				if (params.async === true) {
					return {
						content: [text(JSON.stringify({ taskId: info.taskId, status: "running" }))],
						details: { taskId: info.taskId, status: "running" },
					};
				}

				const final = await promise;
				if (final.status === "completed") {
					return {
						content: [text(final.result ?? "")],
						details: { taskId: final.taskId, status: final.status, durationMs: final.durationMs },
					};
				}
				return {
					content: [text(formatTaskStatus(final, maxResultChars))],
					isError: true,
					details: {
						taskId: final.taskId,
						status: final.status,
						durationMs: final.durationMs,
						error: final.error,
					},
				};
			},
		});

		pi.registerTool<typeof TaskStatusParams, Record<string, unknown>>({
			name: "task_status",
			label: "Subagent task status",
			description: "Get status, duration, and result preview for a subagent task.",
			parameters: TaskStatusParams,
			defaultActive: false,
			execute: async (_id: string, params: TaskStatusParams) => {
				const info = params.taskId ? store.get(params.taskId) : undefined;
				if (!info) {
					return {
						content: [text(`Unknown or missing taskId: ${params.taskId || "(empty)"}`)],
						isError: true,
						details: { error: `Unknown taskId: ${params.taskId}` },
					};
				}
				return {
					content: [text(formatTaskStatus(info, maxResultChars))],
					details: {
						taskId: info.taskId,
						status: info.status,
						durationMs: info.durationMs,
						resultPreview: formatResultPreview(info.error ?? info.result ?? "", maxResultChars),
					},
				};
			},
		});

		pi.registerTool<typeof TaskListParams, Record<string, unknown>>({
			name: "task_list",
			label: "List subagent tasks",
			description: "List recent subagent tasks with taskId, status, description, startedAt, and durationMs.",
			parameters: TaskListParams,
			defaultActive: false,
			execute: async (_id: string, params: TaskListParams) => {
				const tasks = store.list(params.limit ?? DEFAULT_LIST_LIMIT).map((t) => ({
					taskId: t.taskId,
					status: t.status,
					description: t.description,
					startedAt: t.startedAt,
					durationMs: t.durationMs,
				}));
				return {
					content: [text(formatTaskList(tasks))],
					details: { tasks },
				};
			},
		});

		pi.registerTool<typeof TaskCancelParams, Record<string, unknown>>({
			name: "task_cancel",
			label: "Cancel subagent task",
			description: "Abort a running or queued subagent task and mark it cancelled.",
			parameters: TaskCancelParams,
			defaultActive: false,
			execute: async (_id: string, params: TaskCancelParams) => {
				const existing = params.taskId ? store.get(params.taskId) : undefined;
				if (!existing) {
					return {
						content: [text(`Unknown or missing taskId: ${params.taskId || "(empty)"}`)],
						isError: true,
						details: { error: `Unknown taskId: ${params.taskId}` },
					};
				}
				const entry = running.get(existing.taskId);
				if (existing.status === "running") {
					if (entry) {
						entry.cancelled = true;
						entry.controller.abort();
					}
					const now = Date.now();
					const updated = store.update(existing.taskId, {
						status: "cancelled",
						endedAt: now,
						durationMs: now - existing.startedAt,
						error: "Cancelled",
					});
					return {
						content: [text(`Task ${updated.taskId} cancelled.`)],
						details: { taskId: updated.taskId, status: updated.status, durationMs: updated.durationMs },
					};
				}
				return {
					content: [text(`Task ${existing.taskId} is already ${existing.status}.`)],
					details: { taskId: existing.taskId, status: existing.status, durationMs: existing.durationMs },
				};
			},
		});

		pi.on?.("session_before_unload", () => {
			for (const entry of running.values()) {
				if (!entry.settled) return { cancel: true, reason: "a subagent task is running" };
			}
			return undefined;
		});

		pi.on("session_shutdown", async () => {
			for (const entry of running.values()) {
				if (!entry.settled) {
					entry.cancelled = true;
					entry.controller.abort();
				}
			}
			store.cancelAll();
		});
	};
}

export default createSubagentTaskExtension();
