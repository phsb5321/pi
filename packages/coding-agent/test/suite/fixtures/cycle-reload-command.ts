/**
 * Test-only extension for the attach-cycle row (RAM-29): it records every `session_start` the host
 * emits for a hosted session, so a test can count real reloads from outside the host.
 *
 * One line per event in the file named by `RAM29_RECEIPT`: `event:<reason>`. The reload itself is the
 * host's own `/reload` command (`HOST_COMMANDS`), not an extension command.
 *
 * It reads no credential and calls no provider. It is never installed for a real seat.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

export default function (pi: ExtensionAPI) {
	const receipt = process.env.RAM29_RECEIPT;
	pi.on("session_start", (event) => {
		if (receipt) appendFileSync(receipt, `event:${event.reason}\n`);
	});
}
