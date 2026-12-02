import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createSharedPromptEffects } from "../src/modes/rpc/shared-prompt-effects.ts";

const identity = { roomId: "room-a", paneId: "p1", terminalId: "t1", sessionId: "s1" };
const prompt = (id: string, message = "private fixture text") => ({ type: "prompt" as const, id, message });

describe("durable shared prompt effects", () => {
	it("keeps intent across database reopen and refuses repeated or unresolved commands", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-effects-"));
		const path = join(dir, "effects.sqlite");
		let db = new DatabaseSync(path);
		try {
			const effects = createSharedPromptEffects(db);
			const one = effects.begin(identity, prompt("first"), "fixture", "model", null);
			one.acknowledge();
			one.settle("entry-a");
			const pending = effects.begin(identity, prompt("uncertain"), "fixture", "model", "entry-a");
			pending.acknowledge();
			db.close();
			db = new DatabaseSync(path);
			const reopened = createSharedPromptEffects(db);
			expect(() =>
				reopened.begin(identity, prompt("first", "different payload"), "fixture", "model", "entry-a"),
			).toThrow("already recorded");
			expect(() => reopened.begin(identity, prompt("uncertain"), "fixture", "model", "entry-a")).toThrow(
				"already recorded",
			);
			expect(() => reopened.begin(identity, prompt("new"), "fixture", "model", "entry-a")).toThrow("unresolved");
			const second = reopened.begin(
				{ ...identity, roomId: "room-b", sessionId: "s2" },
				prompt("first"),
				"fixture",
				"model",
				null,
			);
			second.uncertain();
			expect(
				db.prepare("SELECT state FROM shared_prompt_effects_v1 WHERE session_id='s1' AND request_id='first'").get(),
			).toMatchObject({ state: "settled_unverified" });
			expect(db.prepare("SELECT count(*) AS n FROM shared_prompt_effects_v1").get()).toMatchObject({ n: 3 });
			expect(
				db
					.prepare(
						"SELECT payload_sha256,payload_bytes FROM shared_prompt_effects_v1 WHERE session_id='s1' AND request_id='first'",
					)
					.get(),
			).toMatchObject({
				payload_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
				payload_bytes: expect.any(Number),
			});
		} finally {
			db.close();
			rmSync(dir, { recursive: true });
		}
	});
	it("refuses duplicate reservations across two connections before any work is admitted", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-effects-race-"));
		const path = join(dir, "effects.sqlite");
		const a = new DatabaseSync(path);
		const b = new DatabaseSync(path);
		try {
			const x = createSharedPromptEffects(a);
			const y = createSharedPromptEffects(b);
			expect(() => x.begin(identity, prompt(""), "fixture", "model", null)).toThrow("stable request ID");
			const effect = x.begin(identity, prompt("same"), "fixture", "model", null);
			expect(() => y.begin(identity, prompt("same"), "fixture", "model", null)).toThrow("already recorded");
			expect(() => y.begin(identity, prompt("different"), "fixture", "model", null)).toThrow("unresolved");
			effect.uncertain();
			expect(() => y.begin(identity, prompt("different"), "fixture", "model", null)).toThrow("unresolved");
		} finally {
			a.close();
			b.close();
			rmSync(dir, { recursive: true });
		}
	});
});
