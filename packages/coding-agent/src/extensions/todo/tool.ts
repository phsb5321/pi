// The todowrite tool definition: session-scoped working-plan with persistence.

import { type Static, Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../../core/extensions/types.ts";
import {
	allCompleted,
	normalizeTodos,
	renderTodoWidgetLines,
	summarizeTodos,
	type TodoItem,
	type TodoList,
} from "./state.ts";

export const TODOWRITE_TOOL_NAME = "todowrite";
export const TODO_ENTRY_TYPE = "todo";

const todoItemSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "Stable item id. Auto-assigned if omitted." })),
	content: Type.String({ minLength: 1, maxLength: 500, description: "Task description." }),
	status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")], {
		description: "Current status.",
	}),
});

export const todowriteSchema = Type.Object({
	todos: Type.Array(todoItemSchema, {
		description: "Full todo list. Replaces the previous list entirely.",
	}),
});

export type TodowriteInput = Static<typeof todowriteSchema>;

export interface TodowriteDetails {
	todos: TodoItem[];
	summary: ReturnType<typeof summarizeTodos>;
}

export interface TodoToolOptions {
	/** Called when widget should update. Injected for tests to capture widget calls. */
	onSetWidget?: (key: string, lines: string[] | undefined) => void;
	/** When true, clear widget after all todos completed. */
	clearWidgetWhenDone?: boolean;
}

export interface TodoState {
	items: TodoItem[];
	revision: number;
}

/** Parse todos from prepareArguments: handles { items }, raw array, JSON-string todos. */
function coerceTodosInput(raw: unknown): unknown[] {
	if (Array.isArray(raw)) return raw;
	if (raw && typeof raw === "object") {
		const obj = raw as Record<string, unknown>;
		if (Array.isArray(obj.todos)) return obj.todos;
		if (typeof obj.todos === "string") {
			try {
				const parsed: unknown = JSON.parse(obj.todos);
				if (Array.isArray(parsed)) return parsed;
			} catch {
				// fall through
			}
		}
		if (Array.isArray(obj.items)) return obj.items;
	}
	return [];
}

/** Build compact tool-result text: counts + current in-progress + next pending. */
function buildResultText(items: TodoItem[]): string {
	const s = summarizeTodos(items);
	const parts: string[] = [`Updated todo list: ${s.completed}/${s.total} completed`];
	const active = items.find((i) => i.status === "in_progress");
	if (active) parts.push(`In progress: ${active.content}`);
	const next = items.find((i) => i.status === "pending");
	if (next) parts.push(`Next: ${next.content}`);
	if (allCompleted(items)) parts.push("All tasks completed.");
	return parts.join(". ");
}

export function createTodoToolDefinition(
	getState: () => TodoState,
	setState: (s: TodoState) => void,
	appendEntry: ExtensionAPI["appendEntry"],
	options: TodoToolOptions = {},
): ToolDefinition<typeof todowriteSchema, TodowriteDetails> {
	return {
		name: TODOWRITE_TOOL_NAME,
		label: "Todo list",
		description: `Create and update a todo list for the current session. The user sees it as your working plan.

Use it proactively when a task has 3 or more distinct steps, or when the user gives several tasks or asks for a todo list. Skip it for a single simple task or a purely conversational request.

- Send the full list on every call; it replaces the previous one.
- Mark items \`in_progress\` when you start them and \`completed\` as soon as they're actually done.
- Only call it when the list changes.`,
		parameters: todowriteSchema,
		defaultActive: false,
		prepareArguments(raw: unknown): TodowriteInput {
			const arr = coerceTodosInput(raw);
			return { todos: arr as TodowriteInput["todos"] };
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const items = normalizeTodos(params.todos);
			const prev = getState();
			const next: TodoState = { items, revision: prev.revision + 1 };
			setState(next);

			const updatedAt = new Date().toISOString();
			const todoList: TodoList = { items, updatedAt, revision: next.revision };
			appendEntry(TODO_ENTRY_TYPE, todoList);

			updateWidget(items, ctx, options);

			const summary = summarizeTodos(items);
			const text = buildResultText(items);
			return {
				content: [{ type: "text", text }],
				details: { todos: items, summary },
			};
		},
	};
}

function updateWidget(items: TodoItem[], ctx: ExtensionContext | undefined, options: TodoToolOptions): void {
	const setWidget = options.onSetWidget;
	if (!setWidget && !ctx?.hasUI) return;

	if (items.length === 0 || (options.clearWidgetWhenDone && allCompleted(items))) {
		if (setWidget) setWidget(TODOWRITE_TOOL_NAME, undefined);
		else ctx?.ui.setWidget(TODOWRITE_TOOL_NAME, undefined);
		return;
	}

	const lines = renderTodoWidgetLines(items);
	if (setWidget) {
		setWidget(TODOWRITE_TOOL_NAME, lines);
	} else {
		ctx?.ui.setWidget(TODOWRITE_TOOL_NAME, lines);
	}
}

export function updateWidgetFromItems(items: TodoItem[], ctx: ExtensionContext, options: TodoToolOptions = {}): void {
	updateWidget(items, ctx, options);
}
