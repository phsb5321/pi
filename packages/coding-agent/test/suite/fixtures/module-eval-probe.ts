/**
 * Test-only extension: one line per evaluation of this module (`module`) and one per
 * `session_start` its factory serves (`<reason>\t<seat>\t<cwd>`), in the file named by
 * `RAM29_MODULE_RECEIPT`. It reads no credential and calls no provider.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

const receipt = process.env.RAM29_MODULE_RECEIPT;
if (receipt) appendFileSync(receipt, "module\n");

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (event, ctx) => {
		if (receipt) appendFileSync(receipt, `${event.reason}\t${ctx.env.RAM29_SEAT ?? ""}\t${ctx.cwd}\n`);
	});
}
