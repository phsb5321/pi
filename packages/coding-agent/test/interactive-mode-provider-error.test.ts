import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const handle = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	this: object,
	event: AgentSessionEvent,
) => Promise<void>;

describe("provider failures in chat", () => {
	test("resuming old sessions does not display gateway pages or rewrite history", () => {
		initTheme("dark");
		const page = "<html>\n<head></head><body>private-marker</body></html>";
		const message = fauxAssistantMessage("partial answer", { stopReason: "error", errorMessage: page });
		const rendered = stripAnsi(new AssistantMessageComponent(message).render(100).join("\n"));
		expect(rendered).toContain("partial answer");
		expect(rendered).toContain("HTML error page");
		expect(rendered).not.toContain("private-marker");
		expect(message.errorMessage).toBe(page);
	});

	test("a final error already shown in the assistant reply is not printed a second time", async () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const mode = {
			isInitialized: true,
			programStatus: { handleEvent: vi.fn() },
			ui: { requestRender: vi.fn() },
			footer: { invalidate: vi.fn() },
			session: { retryAttempt: 1 },
			streamingComponent: component,
			pendingTools: new Map(),
			maybeSuggestBugReport: vi.fn(),
			showError: vi.fn(),
			clearStatusIndicator: vi.fn(),
		};
		const errorMessage = "You have hit your ChatGPT usage limit.";
		const message = fauxAssistantMessage("", { stopReason: "error", errorMessage });
		await handle.call(mode, { type: "message_end", message });
		await handle.call(mode, { type: "auto_retry_end", attempt: 1, success: false, finalError: errorMessage });
		expect(stripAnsi(component.render(100).join("\n"))).toContain(errorMessage);
		expect(mode.showError).not.toHaveBeenCalled();
		await handle.call(mode, { type: "auto_retry_end", attempt: 1, success: false, finalError: "Retry cancelled" });
		expect(mode.showError).toHaveBeenCalledWith("Retry failed after 1 attempt: Retry cancelled");
		await handle.call(mode, { type: "auto_retry_end", attempt: 2, success: false, finalError: errorMessage });
		expect(mode.showError).toHaveBeenLastCalledWith(`Retry failed after 2 attempts: ${errorMessage}`);
	});
});
