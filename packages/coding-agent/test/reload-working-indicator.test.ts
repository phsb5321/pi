import { describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

type ReloadCtx = Record<string, unknown> & {
	session: Record<string, unknown>;
};
const proto = InteractiveMode.prototype as unknown as {
	reconcileWorkingIndicator: (this: Record<string, unknown>, session: unknown, indicator: unknown) => void;
	handleReloadCommand: (this: ReloadCtx) => Promise<void>;
};

function makeIndicator(kind = "working") {
	return { kind, message: "Working...", setMessage() {}, dispose: vi.fn() };
}

function baseContext(session: Record<string, unknown>, overrides: Record<string, unknown> = {}): ReloadCtx {
	return {
		_reloadInProgress: false,
		activeStatusIndicator: undefined,
		session,
		editor: {},
		editorContainer: { clear() {}, addChild() {} },
		ui: { setFocus() {}, requestRender() {} },
		settingsManager: { getHideThinkingBlock: () => false, getOutputPad: () => 0 },
		keybindings: { reload() {} },
		themeController: { applyFromSettings: async () => {} },
		reconcileWorkingIndicator: proto.reconcileWorkingIndicator,
		clearStatusIndicator() {},
		resetExtensionUI() {},
		rebuildChatFromMessages() {},
		applyRuntimeSettings() {},
		setupAutocompleteProvider() {},
		setupExtensionShortcuts() {},
		showLoadedResources() {},
		maybeSaveImplicitProjectTrustAfterReload: () => false,
		showStatus() {},
		showWarning() {},
		showError() {},
		...overrides,
	};
}

describe("reload working indicator reconciliation", () => {
	it("clears a stale working indicator on reload", async () => {
		const session = {
			isStreaming: false,
			isCompacting: false,
			isIdle: true,
			reload: vi.fn(async () => {}),
			resourceLoader: { getThemes: () => ({ themes: [] }) },
			extensionRunner: {},
			modelRuntime: { getError: () => undefined },
		};
		const clearStatusIndicator = vi.fn(function (this: { activeStatusIndicator?: unknown }) {
			this.activeStatusIndicator = undefined;
		});
		const ctx = baseContext(session, { activeStatusIndicator: makeIndicator("working"), clearStatusIndicator });
		await proto.handleReloadCommand.call(ctx);
		expect(clearStatusIndicator).toHaveBeenCalledWith("working");
		expect(session.reload).toHaveBeenCalledTimes(1);
		expect(ctx._reloadInProgress).toBe(false);
	});

	it("refuses concurrent reloads and resets the guard after a reload failure", async () => {
		const warnings: string[] = [];
		let rejectReload: ((e: Error) => void) | undefined;
		let calls = 0;
		const session = {
			isStreaming: false,
			isCompacting: false,
			reload: vi.fn(
				() =>
					new Promise<void>((_, rej) => {
						calls++;
						rejectReload = rej;
					}),
			),
		};
		const ctx = baseContext(session, {
			reconcileWorkingIndicator: () => {},
			showWarning: (s: string) => warnings.push(s),
		});
		const p1 = proto.handleReloadCommand.call(ctx);
		expect(ctx._reloadInProgress).toBe(true);
		await proto.handleReloadCommand.call(ctx);
		expect(warnings.some((w) => w.includes("already in progress"))).toBe(true);
		await new Promise((r) => setTimeout(r, 20));
		expect(calls).toBe(1);
		rejectReload?.(new Error("synthetic failure"));
		await p1;
		expect(ctx._reloadInProgress).toBe(false);
	});

	it("does not clear a different indicator, rebound session, or compaction indicator", () => {
		const clearStatusIndicator = vi.fn();
		const session = { isStreaming: false, isIdle: true };
		const ind = makeIndicator("working");
		const ctx = baseContext(session, { activeStatusIndicator: makeIndicator("working"), clearStatusIndicator });
		proto.reconcileWorkingIndicator.call(ctx, session, ind);
		expect(clearStatusIndicator).not.toHaveBeenCalled();
		ctx.activeStatusIndicator = ind;
		proto.reconcileWorkingIndicator.call(ctx, { isStreaming: false, isIdle: true }, ind);
		expect(clearStatusIndicator).not.toHaveBeenCalled();
		proto.reconcileWorkingIndicator.call(ctx, session, { kind: "compaction" });
		expect(clearStatusIndicator).not.toHaveBeenCalled();
	});
});
