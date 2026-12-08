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
	pi.on("session_start", (event) => {
		if (receipt) appendFileSync(receipt, `${event.reason}\n`);
	});
	pi.registerCommand("reload", {
		description: "Reload extensions, skills, prompts, themes and context files (test fixture)",
		handler: async (_args, ctx) => {
			await ctx.reload();
		},
	});
}
