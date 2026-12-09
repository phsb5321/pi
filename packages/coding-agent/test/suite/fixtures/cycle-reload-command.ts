/**
 * Test-only extension for the attach-cycle row (RAM-29): it gives a relay pane a `/reload` command.
 *
 * The shared host has no control command for a session reload: `HOST_COMMANDS` is `name`, `thinking`
 * and `abort`, and the built-in TUI `/reload` is not in `AgentSession.getCommands()`. A pane's command
 * line reaches `attachment.command()` -> `runHostCommand` -> `session.prompt("/reload")`, which
 * executes an extension command of that name. Without one, a pane cannot reload a hosted session at
 * all. This fixture registers it, and records every `session_start` reason in the file named by
 * `RAM29_RECEIPT` so a test can count reloads from outside the host.
 *
 * It reads no credential and calls no provider. It is never installed for a real seat.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

export default function (pi: ExtensionAPI) {
	const receipt = process.env.RAM29_RECEIPT;
	const record = (reason: string) => {
		if (receipt) appendFileSync(receipt, `${reason}\n`);
	};
	// `event:<reason>` is the host's own session_start; `cmd:reload` is this command's receipt.
	pi.on("session_start", (event) => record(`event:${event.reason}`));
	pi.registerCommand("reload", {
		description: "Reload extensions, skills, prompts, themes and context files (test fixture)",
		handler: async (_args, ctx) => {
			// AgentSession.reload() refuses while a response is still streaming. A pane submits as
			// soon as the answer is on screen, so wait for the run to settle and retry.
			for (let attempt = 0; attempt < 40; attempt++) {
				try {
					await ctx.reload();
					// The command itself is the reload receipt, independent of whether the host emits
					// its own session_start for the reload.
					record("cmd:reload");
					return;
				} catch (error) {
					if (!String(error).includes("Wait for the current response")) throw error;
					await ctx.waitForIdle();
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}
			throw new Error("reload never became available");
		},
	});
}
