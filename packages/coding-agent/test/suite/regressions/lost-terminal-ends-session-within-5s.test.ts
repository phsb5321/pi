import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import { emitSessionShutdownEvent } from "../../../src/core/extensions/runner.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "../harness.ts";
import { errnoError, type HandlerContext, type InteractiveModePrivates } from "./signal-handler-context.ts";

// Upstream 1.8.0 (#12701): a lost terminal ends pi like a hangup. Fleet seam: a Herdr pane closed
// under a seat is a lost terminal. The seat's real session must run its extension cleanup once,
// leave the transcript on disk, and exit with 129 inside 5 s even when a cleanup handler never
// returns, so no dead seat lingers for the next census.

const proto = InteractiveMode.prototype as unknown as InteractiveModePrivates;

const tempDirs: string[] = [];
const harnesses: Harness[] = [];
let context: HandlerContext | undefined;

afterEach(() => {
	context?.unregisterSignalHandlers();
	context = undefined;
	// Drops the pending forced-exit timer, which would call the real process.exit later.
	vi.useRealTimers();
	vi.restoreAllMocks();
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real seat: a persisted session, the faux provider, and one extension whose cleanup may hang. */
async function startSeat(options: {
	hang: boolean;
}): Promise<{ harness: Harness; sessionFile: string; cleanups: string[] }> {
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-lost-terminal-"));
	tempDirs.push(sessionDir);
	const sessionFile = join(sessionDir, "session.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "seat", timestamp: new Date().toISOString(), cwd: sessionDir })}\n`,
	);
	const cleanups: string[] = [];
	const harness = await createHarness({
		sessionManager: SessionManager.open(sessionFile),
		extensionFactories: [
			(pi) => {
				pi.on("session_shutdown", async (event) => {
					cleanups.push(event.reason);
					if (options.hang) await new Promise<void>(() => {});
				});
			},
		],
	});
	harnesses.push(harness);
	return { harness, sessionFile, cleanups };
}

/** The interactive mode's own terminal-loss handler over the real session's shutdown path. */
function armTerminalLoss(harness: Harness) {
	vi.useFakeTimers();
	const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const ctx: HandlerContext = {
		isShuttingDown: false,
		terminalLost: false,
		signalCleanupHandlers: [],
		runtimeHost: {
			dispose: vi.fn(async () => {
				await emitSessionShutdownEvent(harness.session.extensionRunner, {
					type: "session_shutdown",
					reason: "quit",
				});
			}),
		},
		shutdown: async () => {},
		unregisterSignalHandlers: () => proto.unregisterSignalHandlers.call(ctx),
		handleTerminalLost: (error: Error) => proto.handleTerminalLost.call(ctx, error),
		uncaughtCrash: (error: Error) => proto.uncaughtCrash.call(ctx, error),
		recordCrash: vi.fn(() => true),
		getCrashExtensionHint: () => undefined,
		crashReportInstructions: () => "",
		ui: { stop: vi.fn() },
	};
	context = ctx;
	proto.registerSignalHandlers.call(ctx);
	return { ctx, exit };
}

test("a lost terminal runs the seat's session cleanup once and exits with 129 inside 5 s", async () => {
	const { harness, sessionFile, cleanups } = await startSeat({ hang: false });
	harness.setResponses([fauxAssistantMessage("first turn done")]);
	await harness.session.prompt("first turn");
	expect(readFileSync(sessionFile, "utf8")).toContain("first turn");

	const { ctx, exit } = armTerminalLoss(harness);
	const error = errnoError("write EPIPE", "EPIPE");
	process.stdout.emit("error", error);
	await vi.advanceTimersByTimeAsync(5000);

	// The extension cleaned up exactly once, before any terminal write, and pi exited inside the bound.
	expect(cleanups).toEqual(["quit"]);
	expect(ctx.runtimeHost.dispose).toHaveBeenCalledOnce();
	expect(exit).toHaveBeenCalledWith(129);
	expect(ctx.recordCrash).toHaveBeenCalledExactlyOnceWith("terminal_lost", error);
	expect(ctx.ui.stop).not.toHaveBeenCalled();
	// The transcript of the finished turn is on disk.
	expect(readFileSync(sessionFile, "utf8")).toContain("first turn");
});

test("a cleanup handler that never returns still ends the seat inside 5 s", async () => {
	const { harness, cleanups } = await startSeat({ hang: true });
	const { exit } = armTerminalLoss(harness);

	process.stdout.emit("error", errnoError("write EPIPE", "EPIPE"));
	await vi.advanceTimersByTimeAsync(0);
	expect(cleanups).toEqual(["quit"]);
	await vi.advanceTimersByTimeAsync(4999);
	expect(exit).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(exit).toHaveBeenCalledWith(129);
});
