import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalBashOperations } from "../src/core/tools/bash.ts";
import { findBwrapBinary, resolveBashSandboxMode, wrapBashOperationsInBwrap } from "../src/core/tools/bash-sandbox.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("bash sandbox mode selection", () => {
	it("defaults to off when option and env are unset", () => {
		expect(resolveBashSandboxMode(undefined, {})).toBe("off");
	});

	it("enables bwrap only on Linux when requested explicitly", () => {
		if (process.platform === "linux") {
			expect(resolveBashSandboxMode("bwrap", {})).toBe("bwrap");
			expect(resolveBashSandboxMode(undefined, { PI_BASH_SANDBOX: "bwrap" })).toBe("bwrap");
		} else {
			expect(resolveBashSandboxMode("bwrap", {})).toBe("off");
		}
		expect(resolveBashSandboxMode("off", { PI_BASH_SANDBOX: "bwrap" })).toBe("off");
	});

	it("refuses bwrap mode clearly when bwrap is not installed", () => {
		expect(() =>
			wrapBashOperationsInBwrap(createLocalBashOperations(), {
				env: { PATH: "/nonexistent-empty-bin-dir" },
			}),
		).toThrow(/bwrap.*not found on PATH/i);
	});
});

const bwrapBin =
	process.platform === "linux"
		? (findBwrapBinary({ PATH: process.env.PATH }) ??
			(existsSync("/nix/store/6ilvnj7fp3gpgsigkxa23bnvxnxbl0d9-bubblewrap-0.13.1/bin/bwrap")
				? "/nix/store/6ilvnj7fp3gpgsigkxa23bnvxnxbl0d9-bubblewrap-0.13.1/bin/bwrap"
				: undefined))
		: undefined;

describe.skipIf(!bwrapBin)("bwrap OS sandbox execution", () => {
	function makeOps() {
		const cwd = mkdtempSync(join(tmpdir(), "pi-bwrap-wd-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-bwrap-outside-"));
		dirs.push(cwd, outside);
		const canary = join(outside, "canary-secret.txt");
		writeFileSync(canary, "TOP_SECRET_CANARY_VALUE\n");
		const inner = createLocalBashOperations({
			env: { PATH: process.env.PATH, BASH_ENV_SECRET: "ambient_secret_do_not_leak" },
		});
		return { cwd, outside, canary, ops: wrapBashOperationsInBwrap(inner, { bwrapPath: bwrapBin! }) };
	}

	it("executes benign commands and writes inside cwd", async () => {
		const { cwd, ops } = makeOps();
		let out = "";
		const r = await ops.exec("echo ok > out.txt && cat out.txt", cwd, {
			onData: (d) => {
				out += d.toString();
			},
		});
		expect(r.exitCode).toBe(0);
		expect(out).toContain("ok");
		expect(readFileSync(join(cwd, "out.txt"), "utf8")).toBe("ok\n");
	});

	it("cannot read host canary files outside cwd or write outside cwd", async () => {
		const { cwd, canary, outside, ops } = makeOps();
		const leakMarker = join(outside, "escaped.txt");
		let out = "";
		await ops.exec(`cat ${canary}; echo > ${leakMarker}`, cwd, {
			onData: (d) => {
				out += d.toString();
			},
		});
		expect(out).not.toContain("TOP_SECRET_CANARY_VALUE");
		expect(existsSync(leakMarker)).toBe(false);
	});

	it("strips ambient environment secrets", async () => {
		const { cwd, ops } = makeOps();
		let out = "";
		await ops.exec("echo VAR=$BASH_ENV_SECRET", cwd, {
			onData: (d) => {
				out += d.toString();
			},
		});
		expect(out).not.toContain("ambient_secret_do_not_leak");
	});

	it("has no external network connectivity", async () => {
		const { cwd, ops } = makeOps();
		let out = "";
		const r = await ops.exec(
			"python3 -c \"import socket; socket.create_connection(('1.1.1.1',53),2); print('CONNECTED')\" || echo NET_BLOCKED",
			cwd,
			{
				onData: (d) => {
					out += d.toString();
				},
				timeout: 15,
			},
		);
		expect(out).toContain("NET_BLOCKED");
		expect(out).not.toContain("\nCONNECTED");
		expect(r.exitCode).toBe(0);
	});

	it("honors cancellation signals", async () => {
		const { cwd, ops } = makeOps();
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 150);
		await expect(ops.exec("sleep 30", cwd, { onData: () => {}, signal: ac.signal })).rejects.toThrow(/aborted/i);
	});
});
