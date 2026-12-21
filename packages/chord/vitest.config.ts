// Chord's Node tests use workspace sources and canonical temporary paths.

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

// Spawned processes and bundles still need built workspace packages.
export default defineConfig({
	test: {
		environment: "node",
		// CI only: timing-sensitive tests miss their deadline now and then on a shared runner; a real defect fails every attempt.
		retry: process.env.CI ? 2 : 0,
		// CI only: the shared runner is slower than the 5000 ms default allows (runs 644 and 652: durable tests needed about 5.7 s on every attempt).
		testTimeout: process.env.CI ? 30000 : 5000,
		// Fixtures and esbuild must name the same files when macOS's temporary directory is a symlink.
		env: { TMPDIR: realpathSync(tmpdir()) },
	},
	resolve: { conditions: ["source"] },
	ssr: { resolve: { conditions: ["source"] } },
});
