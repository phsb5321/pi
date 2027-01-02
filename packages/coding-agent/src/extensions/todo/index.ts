/**
 * The todowrite built-in extension: session-scoped working-plan tool with widget, persistence,
 * and /todos command. Registered inactive; enable with --tools todowrite.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import type { TodoList } from "./state.ts";
import { renderTodoMarkdown } from "./state.ts";
import {
	createTodoToolDefinition,
	TODO_ENTRY_TYPE,
	type TodoState,
	type TodoToolOptions,
	updateWidgetFromItems,
} from "./tool.ts";

export interface TodoExtensionOptions extends TodoToolOptions {
	/** When true, activate todowrite automatically at session start. */
	autoActivate?: boolean;
}

export function createTodoExtension(options: TodoExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		let state: TodoState = { items: [], revision: 0 };

		const getState = (): TodoState => state;
		const setState = (s: TodoState): void => {
			state = s;
		};

		const toolDef = createTodoToolDefinition(getState, setState, pi.appendEntry, options);
		pi.registerTool({ ...toolDef, defaultActive: false });

		// Rebuild state and widget from last persisted todo entry on session start.
		pi.on("session_start", (_event, ctx) => {
			const entries = ctx.sessionManager.getBranch();
			const lastTodo = entries.findLast(
				(e): e is typeof e & { type: "custom" } =>
					e.type === "custom" && (e as { customType?: string }).customType === TODO_ENTRY_TYPE,
			);
			if (lastTodo) {
				const data = (lastTodo as { data?: unknown }).data as TodoList | undefined;
				if (data && Array.isArray(data.items)) {
					state = { items: data.items, revision: data.revision ?? 0 };
					updateWidgetFromItems(state.items, ctx, options);
				}
			}

			if (options.autoActivate) {
				const active = pi.getActiveTools();
				if (!active.includes("todowrite")) {
					pi.setActiveTools([...active, "todowrite"]);
				}
			}
		});

		// Re-render widget after compaction (entries may have been summarized).
		pi.on("session_compact", (_event, ctx) => {
			if (state.items.length > 0) {
				updateWidgetFromItems(state.items, ctx, options);
			}
		});

		// Todo state is persisted in session entries on every write and rebuilt on session_start.
		pi.on?.("session_before_unload", () => undefined);
		pi.registerCommand("todos", {
			description: "Show current todo list",
			async handler(_args, ctx) {
				if (state.items.length === 0) {
					ctx.ui.notify("No todos in this session", "info");
					return;
				}
				ctx.ui.notify(renderTodoMarkdown(state.items), "info");
			},
		});
	};
}

export default createTodoExtension();
