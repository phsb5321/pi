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

export function errnoError(message: string, code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}
