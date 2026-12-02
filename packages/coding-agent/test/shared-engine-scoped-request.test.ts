import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createSharedSessionEngineFactory } from "../src/core/shared-session-engine-factory.ts";

import { createEngineFixture, provider } from "./shared-engine-fixture.ts";

const { optionsFor, runtimeFor } = createEngineFixture();

describe("integrated shared engine credential boundary", () => {
	it("uses the owning seat credential and header at the provider invocation across concurrent seats and rotation", async () => {
		const factory = createSharedSessionEngineFactory();
		const descriptors = await Promise.all(Array.from({ length: 8 }, (_, i) => optionsFor(`scoped-${i}`)));
		const observed: Array<{ seat: string; key: string | undefined }> = [];
		const auths: AuthStorage[] = [];
		const engines = [];
		const command = { type: "api_key" as const, key: "!IFS= read -r value < marker; printf '%s' \"$value\"" };
		try {
			for (const o of descriptors) {
				writeFileSync(join(o.cwd, "marker"), `${o.seatId}-key\n`);
				const auth = AuthStorage.inMemoryScoped(
					{ [provider]: command },
					{ cwd: o.cwd, env: {}, shell: { shell: realpathSync("/bin/sh"), args: ["-c"] } },
				);
				auths.push(auth);
				engines.push(
					await factory.open({
						...o,
						createModelRuntime: () => runtimeFor(auth, (seat, key) => observed.push({ seat, key })),
					}),
				);
			}
			await Promise.all(engines.map((x) => x.session.bindExtensions({})));
			await Promise.all(engines.map((x) => x.session.prompt("local credential fixture")));
			expect(observed.slice().sort((a, b) => a.seat.localeCompare(b.seat))).toEqual(
				descriptors.map((x) => ({ seat: x.seatId, key: `${x.seatId}-key` })),
			);
			observed.length = 0;
			writeFileSync(join(descriptors[0].cwd, "marker"), "rotated-key\n");
			writeFileSync(join(descriptors[1].cwd, "marker"), "other-not-rotated\n");
			await auths[0].modify(provider, async () => command);
			await Promise.all(engines.slice(0, 2).map((x) => x.session.prompt("local rotation fixture")));
			expect(observed.slice().sort((a, b) => a.seat.localeCompare(b.seat))).toEqual([
				{ seat: "scoped-0", key: "rotated-key" },
				{ seat: "scoped-1", key: "scoped-1-key" },
			]);
		} finally {
			for (const x of engines.reverse()) x.close();
		}
	});
});
