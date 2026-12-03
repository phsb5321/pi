#!/usr/bin/env node
import { runSharedHost } from "./shared-host.ts";

void runSharedHost().catch(() => {
	console.error("Shared host startup refused");
	process.exitCode = 1;
});
