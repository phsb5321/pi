// Pure state types and functions for the todowrite extension.

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
	id: string;
	content: string;
	status: TodoStatus;
}

export interface TodoList {
	items: TodoItem[];
	updatedAt: string;
	revision: number;
}

export interface TodoSummary {
	total: number;
	completed: number;
	inProgress: number;
	pending: number;
	remaining: number;
}

const VALID_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "completed"]);

/** Assign deterministic ids t1, t2, ... to items that have no id. */
function assignIds(raw: Array<{ id?: string; content: string; status: TodoStatus }>): TodoItem[] {
	return raw.map((item, i) => ({
		id: item.id && item.id.trim() !== "" ? item.id.trim() : `t${i + 1}`,
		content: item.content,
		status: item.status,
	}));
}

/**
 * Validate and normalize raw input into TodoItem[].
 * Throws with a descriptive message on invalid input.
 */
export function normalizeTodos(input: unknown): TodoItem[] {
	if (!Array.isArray(input)) {
		throw new Error("todos must be an array");
	}
	if (input.length > 100) {
		throw new Error("todos list exceeds 100-item limit");
	}

	const raw: Array<{ id?: string; content: string; status: TodoStatus }> = [];

	for (let i = 0; i < input.length; i++) {
		const item = input[i];
		if (!item || typeof item !== "object") {
			throw new Error(`todos[${i}]: must be an object`);
		}
		const obj = item as Record<string, unknown>;

		if (typeof obj.content !== "string" || obj.content.trim() === "") {
			throw new Error(`todos[${i}]: content must be a non-empty string`);
		}
		if (obj.content.length > 500) {
			throw new Error(`todos[${i}]: content exceeds 500 characters`);
		}
		if (typeof obj.status !== "string" || !VALID_STATUSES.has(obj.status)) {
			throw new Error(`todos[${i}]: status must be one of pending, in_progress, completed`);
		}
		const id = obj.id !== undefined ? String(obj.id) : undefined;
		raw.push({ id, content: obj.content.trim(), status: obj.status as TodoStatus });
	}

	const items = assignIds(raw);

	// Reject duplicate explicit ids.
	const idsSeen = new Set<string>();
	for (const item of items) {
		if (idsSeen.has(item.id)) {
			throw new Error(`todos: duplicate id "${item.id}"`);
		}
		idsSeen.add(item.id);
	}

	return items;
}

export function summarizeTodos(items: TodoItem[]): TodoSummary {
	let completed = 0;
	let inProgress = 0;
	let pending = 0;
	for (const item of items) {
		if (item.status === "completed") {
			completed++;
		} else if (item.status === "in_progress") {
			inProgress++;
		} else {
			pending++;
		}
	}
	return {
		total: items.length,
		completed,
		inProgress,
		pending,
		remaining: inProgress + pending,
	};
}

export function allCompleted(items: TodoItem[]): boolean {
	return items.length > 0 && items.every((item) => item.status === "completed");
}

const STATUS_ICONS: Record<TodoStatus, string> = {
	pending: "[ ]",
	in_progress: "[>]",
	completed: "[x]",
};

/** Render todos as a compact checkbox list suitable for LLM context and markdown display. */
export function renderTodoMarkdown(items: TodoItem[]): string {
	if (items.length === 0) return "No todos.";
	return items.map((item) => `- ${STATUS_ICONS[item.status]} ${item.content}`).join("\n");
}

/** Render short lines for ctx.ui.setWidget. */
export function renderTodoWidgetLines(items: TodoItem[], maxLines = 8): string[] {
	if (items.length === 0) return [];
	const summary = summarizeTodos(items);
	const header = `TODO (${summary.completed}/${summary.total})`;
	const lines: string[] = [header];

	const display = items.slice(0, maxLines - 1);
	for (const item of display) {
		const icon = STATUS_ICONS[item.status];
		const text = item.content.length > 40 ? `${item.content.slice(0, 37)}...` : item.content;
		lines.push(`  ${icon} ${text}`);
	}
	if (items.length > maxLines - 1) {
		lines.push(`  ... (+${items.length - (maxLines - 1)} more)`);
	}
	return lines;
}
