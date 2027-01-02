/**
 * Opt-in task-ledger extension: pure task ledger reducer plus an inactive `task_ledger` tool.
 * Enable with --task-ledger and activate the tool via --tools task_ledger.
 */

import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";

export type TaskStatus = "todo" | "doing" | "done";

export interface LedgerTask {
	id: string;
	title: string;
	status: TaskStatus;
	createdAt: number;
	updatedAt: number;
}

export interface TaskLedger {
	tasks: LedgerTask[];
}

export type LedgerAction =
	| { type: "add"; id: string; title: string; now: number }
	| { type: "start" | "complete" | "reopen" | "remove"; id: string; now: number }
	| { type: "clear"; now: number };

export interface LedgerSummary {
	total: number;
	todo: number;
	doing: number;
	done: number;
}

export const TASK_LEDGER_ENTRY_TYPE = "task-ledger";
export const TASK_LEDGER_FLAG = "task-ledger";

export function createLedger(): TaskLedger {
	return { tasks: [] };
}

function findIndexOrThrow(ledger: TaskLedger, id: string): number {
	const index = ledger.tasks.findIndex((t) => t.id === id);
	if (index === -1) throw new Error(`Task not found: ${id}`);
	return index;
}

function replaceTask(ledger: TaskLedger, index: number, next: LedgerTask): TaskLedger {
	const tasks = ledger.tasks.slice();
	tasks[index] = next;
	return { tasks };
}

function applyTransition(ledger: TaskLedger, action: Extract<LedgerAction, { id: string }>): TaskLedger {
	if (action.type === "remove") {
		const index = findIndexOrThrow(ledger, action.id);
		return { tasks: ledger.tasks.filter((_t, i) => i !== index) };
	}
	const index = findIndexOrThrow(ledger, action.id);
	const current = ledger.tasks[index];
	const nextStatus: Record<string, TaskStatus> = {
		start: "doing",
		complete: "done",
		reopen: "todo",
	};
	const allowed: Record<string, TaskStatus[]> = {
		start: ["todo"],
		complete: ["todo", "doing"],
		reopen: ["done"],
	};
	if (!allowed[action.type].includes(current.status)) {
		throw new Error(`Cannot ${action.type} task ${action.id} from status ${current.status}`);
	}
	const status = nextStatus[action.type];
	return replaceTask(ledger, index, { ...current, status, updatedAt: action.now });
}

export function applyLedgerAction(ledger: TaskLedger, action: LedgerAction): TaskLedger {
	if (action.type === "clear") return createLedger();
	if (action.type === "add") {
		const id = action.id.trim();
		const title = action.title.trim();
		if (!id) throw new Error("Task id must not be empty");
		if (!title) throw new Error("Task title must not be empty");
		if (ledger.tasks.some((t) => t.id === id)) {
			throw new Error(`Duplicate open task id: ${id}`);
		}
		const task: LedgerTask = { id, title, status: "todo", createdAt: action.now, updatedAt: action.now };
		return { tasks: [...ledger.tasks, task] };
	}
	return applyTransition(ledger, action);
}

export function summarizeLedger(ledger: TaskLedger): LedgerSummary {
	const summary: LedgerSummary = { total: ledger.tasks.length, todo: 0, doing: 0, done: 0 };
	for (const task of ledger.tasks) summary[task.status] += 1;
	return summary;
}

export function formatLedgerMarkdown(ledger: TaskLedger): string {
	const s = summarizeLedger(ledger);
	const lines = [`# Task Ledger (${s.done}/${s.total} done)`, ""];
	if (ledger.tasks.length === 0) {
		lines.push("_No tasks._");
		return lines.join("\n");
	}
	const boxes: Record<TaskStatus, string> = { todo: "[ ]", doing: "[~]", done: "[x]" };
	for (const t of ledger.tasks) lines.push(`- ${boxes[t.status]} \`${t.id}\` ${t.title}`);
	return lines.join("\n");
}

const taskLedgerSchema = Type.Object({
	action: Type.Union(["add", "start", "complete", "reopen", "remove", "clear"].map((v) => Type.Literal(v))),
	id: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
});

type ToolParams = Static<typeof taskLedgerSchema>;

function toAction(params: ToolParams, now: number): LedgerAction {
	if (params.action === "clear") return { type: "clear", now };
	if (!params.id) throw new Error(`Action ${params.action} requires id`);
	if (params.action === "add") return { type: "add", id: params.id, title: params.title ?? "", now };
	return { type: params.action, id: params.id, now };
}

export function createTaskLedgerExtension(): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		let ledger = createLedger();
		pi.registerFlag(TASK_LEDGER_FLAG, {
			description: "Enable the task-ledger tool and persistence",
			type: "boolean",
		});
		pi.on?.("session_before_unload", () => undefined);

		pi.registerTool({
			name: "task_ledger",
			label: "Task Ledger",
			description: "Manage a persistent task ledger (add, start, complete, reopen, remove, clear).",
			parameters: taskLedgerSchema,
			defaultActive: false,
			execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
				if (pi.getFlag(TASK_LEDGER_FLAG) !== true) {
					return Promise.resolve({
						content: [{ type: "text" as const, text: "task-ledger is disabled (pass --task-ledger)" }],
						details: { enabled: false, ledger },
					});
				}
				const next = applyLedgerAction(ledger, toAction(params, Date.now()));
				ledger = next;
				pi.appendEntry(TASK_LEDGER_ENTRY_TYPE, ledger);
				const text = `${formatLedgerMarkdown(ledger)}\n${JSON.stringify(summarizeLedger(ledger))}`;
				return Promise.resolve({
					content: [{ type: "text" as const, text }],
					details: { enabled: true, ledger },
				});
			},
		});
	};
}

export default createTaskLedgerExtension();
