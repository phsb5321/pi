// Builds the pane relay (packages/coding-agent/relay/pi-relay.c) into dist/relay/pi-relay.
// Part of the coding-agent build; `CC` selects the compiler (default `cc`).
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const packageRoot = new URL("../packages/coding-agent/", import.meta.url);
const output = fileURLToPath(new URL("dist/relay/pi-relay", packageRoot));
mkdirSync(fileURLToPath(new URL("dist/relay/", packageRoot)), { recursive: true });
const run = spawnSync(process.env.CC ?? "cc", ["-O2", "-Wall", "-o", output, fileURLToPath(new URL("relay/pi-relay.c", packageRoot))], {
	stdio: "inherit",
});
if (run.error) console.error(`build-pi-relay: ${run.error.message}`);
process.exit(run.status ?? 1);
