import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";

const root = mkdtempSync(join(tmpdir(), "pi-auth-revocation-"));
const command = { type: "api_key" as const, key: "!IFS= read -r value < marker; printf '%s' \"$value\"" };
function pair(name: string) {
	const cwd = join(root, name);
	mkdirSync(cwd);
	const path = join(cwd, "auth.json");
	const marker = join(cwd, "marker");
	writeFileSync(path, JSON.stringify({ fixture: command, other: command }));
	writeFileSync(marker, "old\n");
	const scope = { cwd, env: {}, shell: { shell: realpathSync("/bin/sh"), args: ["-c"] } };
	return { reader: AuthStorage.createScoped(path, scope), writer: AuthStorage.createScoped(path, scope), marker };
}
describe("observed external credential revocation", () => {
	it("does not reuse a revoked command result after deletion and re-addition", async () => {
		const { reader, writer, marker } = pair("read");
		expect((await reader.read("fixture"))?.key).toBe("old");
		await writer.delete("fixture");
		expect(await reader.read("fixture")).toBeUndefined();
		writeFileSync(marker, "new\n");
		await writer.modify("fixture", async () => command);
		expect((await reader.read("fixture"))?.key).toBe("new");
	});
	it("invalidates a revoked provider observed through list without touching the unrelated cache", async () => {
		const { reader, writer, marker } = pair("list");
		expect((await reader.read("fixture"))?.key).toBe("old");
		expect((await reader.read("other"))?.key).toBe("old");
		await writer.delete("fixture");
		expect((await reader.list()).map((x) => x.providerId)).not.toContain("fixture");
		writeFileSync(marker, "new\n");
		await writer.modify("fixture", async () => command);
		expect((await reader.read("fixture"))?.key).toBe("new");
		expect((await reader.read("other"))?.key).toBe("old");
	});
});
