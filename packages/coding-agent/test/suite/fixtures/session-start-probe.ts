/**
 * Test-only extension for the session_start row: it records every `session_start` it observes.
 *
 * One line per event in the file named by `RAM29_SESSION_START_RECEIPT`:
 *   <reason>\t<ctx.cwd>\t<ctx.env.RAM29_SEAT>
 * so a test can prove which session's extensions saw which event, with which cwd and env.
 * It reads no credential and calls no provider. It is never installed for a real seat.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (event, ctx) => {
		const receipt = process.env.RAM29_SESSION_START_RECEIPT;
		if (!receipt) return;
		appendFileSync(receipt, `${event.reason}\t${ctx.cwd}\t${ctx.env.RAM29_SEAT ?? ""}\n`);
	});
}
