import { vi } from "vitest";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

// The handler context and the private-method shapes that the signal and terminal-loss regression tests
// use to drive InteractiveMode's handlers directly (#5080, #12701). Declared once, so the two tests share it.

export type HandlerContext = {
	isShuttingDown: boolean;
	terminalLost: boolean;
	signalCleanupHandlers: Array<() => void>;
	runtimeHost: { dispose: () => Promise<void> };
	shutdown: () => Promise<void>;
	unregisterSignalHandlers: () => void;
	handleTerminalLost: (error: Error) => void;
	uncaughtCrash: (error: Error) => never;
	recordCrash: (kind: string, error: unknown) => boolean;
	getCrashExtensionHint: () => string | undefined;
	crashReportInstructions: () => string;
	ui: { stop: () => void };
};

export type InteractiveModePrivates = {
	registerSignalHandlers(this: HandlerContext): void;
	unregisterSignalHandlers(this: HandlerContext): void;
	handleTerminalLost(this: HandlerContext, error: Error): void;
	uncaughtCrash(this: HandlerContext, error: Error): never;
};

/** InteractiveMode's private handler methods, as the regression tests call them. */
export const proto = InteractiveMode.prototype as unknown as InteractiveModePrivates;

/** A handler context for the signal and terminal-loss paths, with the session cleanup under test. */
export function createHandlerContext(dispose: () => Promise<void> = async () => {}): HandlerContext {
	const context: HandlerContext = {
		isShuttingDown: false,
		terminalLost: false,
		signalCleanupHandlers: [],
		runtimeHost: { dispose: vi.fn(dispose) },
		shutdown: vi.fn(async () => {}),
		unregisterSignalHandlers: () => proto.unregisterSignalHandlers.call(context),
		handleTerminalLost: (error: Error) => proto.handleTerminalLost.call(context, error),
		uncaughtCrash: (error: Error) => proto.uncaughtCrash.call(context, error),
		recordCrash: vi.fn(() => true),
		getCrashExtensionHint: () => undefined,
		crashReportInstructions: () => "",
		ui: { stop: vi.fn() },
	};
	return context;
}

export function errnoError(message: string, code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}
