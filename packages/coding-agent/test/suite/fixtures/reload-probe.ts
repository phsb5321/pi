/** Synthetic, never invoked transports. Both seats deliberately use the same API and source ID. */
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { getApiProvider, getApiProviders, registerApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

export default function (pi: ExtensionAPI) {
	const receipt = process.env.RAM29_RECEIPT;
	let own: ReturnType<typeof getApiProvider>;
	function record(reason: string, seat: string | undefined) {
		if (!receipt) return;
		const apis = getApiProviders()
			.map((provider) => provider.api)
			.sort()
			.join(",");
		appendFileSync(receipt, `event:${reason}\t${seat}\t${apis}\t${getApiProvider("probe:common") === own}\n`);
	}
	pi.on("session_start", async (event, ctx) => {
		if (event.reason === "reload" && receipt) {
			appendFileSync(receipt, "event:waiting\ta\t\tfalse\n");
			const deadline = Date.now() + 20_000;
			while (!existsSync(`${receipt}.release`)) {
				if (Date.now() > deadline) throw new Error("Missing fixture reload release");
				await setTimeout(20);
			}
		}
		const seat = ctx.env.RAM29_SEAT;
		// A removed v1 at reload; B still needs its own v1 and its own implementation of common.
		const marker = event.reason === "reload" ? "probe:v2" : "probe:v1";
		const unused = () => {
			throw new Error("Test marker must never be invoked");
		};
		for (const api of ["probe:common", marker]) {
			registerApiProvider({ api, stream: unused, streamSimple: unused }, "same-source");
		}
		const model = ctx.model;
		if (!model) throw new Error("Missing assigned test model");
		pi.registerProvider(marker, { baseUrl: "https://unused.invalid", apiKey: "test", api: marker, models: [model] });
		own = getApiProvider("probe:common");
		record(event.reason, seat);
	});
	pi.on("before_agent_start", (_event, ctx) => {
		const names = ["probe:v1", "probe:v2"].filter((id) => ctx.modelRegistry.getProvider(id));
		record(`catalog:${names.join(",")}`, ctx.env.RAM29_SEAT);
		record("turn", ctx.env.RAM29_SEAT);
	});
}
