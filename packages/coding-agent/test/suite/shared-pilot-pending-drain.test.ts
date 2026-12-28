import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RelayPane } from "./fixtures/relay-pane.ts";
import {
	control,
	hostArgs,
	makeRoot,
	makeSeat,
	NODE,
	PACKAGE_ROOT,
	type Status,
	sessionFileFor,
	TEST_AUTHORITY,
	waitUntil,
} from "./fixtures/shared-pilot-fixture.ts";

// PI-PENDING-REPLY-DETACH-20261218. An arbitrary command has no continuation in a replacement process.
it.for(["defer", "drain", "attached drain", "restart", "cold restart", "attached restart", "draft", "cold draft"])(
	"pending input: %s",
	{ timeout: 90_000 },
	async (mode, { skip }) => {
		const root = makeRoot();
		const seat = makeSeat(root, "a");
		const draft = mode.endsWith("draft");
		if (draft && statfsSync(root).type !== 0x01021994) {
			rmSync(root, { recursive: true, force: true });
			skip("A private tmpfs is required to restore an unsent draft");
		}
		const file = sessionFileFor(seat, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
		const socket = join(seat.socketDir, "host.sock");
		const probe = join(root, "ask.mjs");
		const receipt = join(root, "receipt");
		const question = "Which beacon?";
		const events = () => (existsSync(receipt) ? readFileSync(receipt, "utf8").trim().split("\n") : []);
		writeFileSync(
			probe,
			`import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.registerCommand("beacon", { handler: async (_, ctx) => {
    const log = line => appendFileSync(${JSON.stringify(receipt)}, line + "\\n");
    log("ask");
    const answer = await ctx.ui.input(${JSON.stringify(question)});
    log(answer === undefined ? "cancel" : "accepted:" + answer);
  }});
}`,
		);
		const draining = mode.endsWith("drain");
		const status = async () => JSON.parse(await control(socket, "status")) as Status & { draining: boolean };
		const start = () =>
			spawn(
				NODE,
				[
					"--import",
					TEST_AUTHORITY,
					join(PACKAGE_ROOT, "dist/shared-pilot-host.js"),
					"--drain-seconds",
					draining ? "15" : "1",
					...hostArgs(seat, { faux: true, extensions: "launcher", extensionPaths: [probe] }).slice(1),
				],
				{
					cwd: seat.cwd,
					env: seat.env({ PI_OFFLINE: "1", XDG_RUNTIME_DIR: root }),
					stdio: ["ignore", "ignore", "inherit"],
				},
			);
		let host = start();
		const panes: RelayPane[] = [];
		async function restart() {
			const exited = once(host, "exit");
			host.kill("SIGTERM");
			expect(await exited).toEqual([0, null]);
			host = start();
		}
		async function detach(pane: RelayPane) {
			pane.kill();
			expect(await pane.exited).toBe(137);
			await waitUntil(async () => (await status()).seats[0]?.attached === false, "detached");
		}
		async function attach(unloaded = false, paneId = "test:a") {
			await waitUntil(
				async () => {
					if (host.exitCode !== null) throw new Error(`host exited ${host.exitCode}`);
					return existsSync(socket) && (await status()).pid === host.pid;
				},
				"new host ready",
				30_000,
			);
			// Like the relay, keep the write side open until the asynchronous grant arrives.
			const request = {
				sessionFile: file,
				unloaded,
				cwd: seat.cwd,
				env: seat.env({ PI_OFFLINE: "1", HERDR_PANE_ID: paneId }),
				model: "faux/echo",
			};
			const client = connect(socket);
			client.write(`open ${JSON.stringify(request)}\n`);
			let reply = "";
			for await (const part of client.setEncoding("utf8")) reply += part;
			const result = reply.trim();
			expect(result).toMatch(/^ok /);
			const pane = new RelayPane(join(PACKAGE_ROOT, "dist/relay/pi-relay"), socket, result.slice(3), 110, 32);
			panes.push(pane);
			await waitUntil(async () => (await status()).seats[0]?.attached === true, "relay attached");
			return pane;
		}
		try {
			const first = await attach();
			await first.waitFor("/ commands");
			await first.type("anchor");
			await first.waitFor("echo: anchor");
			const before = await status();
			expect(readFileSync(file, "utf8")).toContain("anchor");
			const snapshots = () => readdirSync(root).filter((name) => name.startsWith(".pi-draft-"));
			if (draft) {
				first.sendKey("unsent draft");
				await first.waitFor("unsent draft");
				if (mode === "cold draft") await detach(first);
				await restart();
				expect(snapshots()).toHaveLength(1);
				expect(statSync(join(root, snapshots()[0])).mode & 0o777).toBe(0o600);
				if (mode === "draft") {
					const other = await attach(false, "test:b");
					await other.waitFor("echo: anchor");
					expect(other.text()).not.toContain("unsent draft");
					expect(snapshots()).toHaveLength(1);
					await detach(other);
					await restart();
				}
				const resumed = await attach(mode === "cold draft");
				if (mode === "cold draft") resumed.sendKey("!");
				await resumed.waitFor("unsent draft");
				expect(snapshots()).toEqual([]);
				expect(JSON.stringify(await status())).not.toContain("unsent draft");
				expect(readFileSync(file, "utf8")).not.toContain("unsent draft");
				await resumed.type(" END");
				await resumed.waitFor(mode === "cold draft" ? "echo: unsent draft! END" : "echo: unsent draft END");
				expect(readFileSync(file, "utf8").match(/"role":"user"/g)).toHaveLength(2);
				await detach(resumed);
				await restart();
				expect(snapshots()).toEqual([]);
				return;
			}
			await first.type("/beacon");
			await first.waitFor(question);
			first.sendKey("north");
			await first.waitFor("north");
			expect(events()).toEqual(["ask"]);
			const attached = mode.startsWith("attached");
			if (!attached) await detach(first);
			const pending = await status();
			expect(pending.seats[0]).toMatchObject({ pendingDialog: true, attached });
			expect(JSON.stringify(pending)).not.toMatch(/north|Which beacon/);
			const marker = join(seat.home, ".local/state/pi-shared-host/turns", `${pending.seats[0].clientId}.dialog`);
			const cold = mode === "cold restart";
			const exiting = draining ? once(host, "exit") : undefined;
			if (draining) {
				host.kill("SIGTERM");
				await waitUntil(async () => (await status()).draining, "host is draining");
				const other = sessionFileFor(seat, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
				const rejected = connect(socket);
				rejected.write(
					`open ${JSON.stringify({ sessionFile: other, cwd: seat.cwd, env: seat.env({ PI_OFFLINE: "1" }), model: "faux/echo" })}\n`,
				);
				let reply = "";
				for await (const part of rejected.setEncoding("utf8")) reply += part;
				expect(reply).toMatch(/^refused .*draining/);
				expect(existsSync(other)).toBe(false);
			} else if (mode !== "defer") await restart();
			let second = draining && attached ? first : await attach(cold);
			const after = await status();
			expect(after.pid !== before.pid).toBe(!draining && mode !== "defer");
			expect(after.seats[0]).toMatchObject({
				attached: true,
				loaded: !cold,
				sessionId: before.seats[0].sessionId,
				sessionFile: file,
			});
			if (draining || mode === "defer") {
				await second.waitFor(question);
				await second.waitFor("north");
				await second.type("star");
				await waitUntil(() => events().includes("accepted:northstar"), "accepted once");
				if (exiting) {
					expect(await exiting).toEqual([0, null]);
					host = start();
				} else {
					expect((await status()).seats[0]).toMatchObject({ pendingDialog: false });
					await detach(second);
					await restart();
				}
				second = await attach();
				expect((await status()).pid).not.toBe(before.pid);
				await second.waitFor("echo: anchor");
			} else {
				expect(statSync(marker).size).toBe(0);
				expect(statSync(marker).mode & 0o777).toBe(0o600);
				await second.waitFor("interrupted a question");
				await second.type("star");
				await second.type("/beacon");
				second.sendKey("\x1b[200~pasted\x1b[201~\r");
				if (attached) {
					writeFileSync(marker, "unexpected");
					second.sendKey("\x1b");
					await second.waitFor("Input remains blocked");
					expect(readFileSync(marker, "utf8")).toBe("unexpected");
					writeFileSync(marker, "");
				}
				if (cold) {
					expect((await status()).seats[0]).toMatchObject({ loaded: false });
					await detach(second);
					await restart();
					second = await attach(true);
					await second.waitFor("interrupted a question");
				}
				expect(existsSync(marker)).toBe(true);
				second.sendKey("\x1b");
				await second.waitFor("echo: anchor");
			}
			expect(snapshots()).toEqual([]);
			expect(existsSync(marker)).toBe(false);
			await second.type("barrier");
			await second.waitFor("echo: barrier");
			expect(events()).toEqual(draining || mode === "defer" ? ["ask", "accepted:northstar"] : ["ask"]);
			const transcript = readFileSync(file, "utf8");
			expect(transcript).toContain("echo: barrier");
			expect(transcript).not.toMatch(/north|Which beacon|"star"|echo: star|pasted/);
			expect(transcript.match(/"role":"user"/g)).toHaveLength(2);
		} finally {
			for (const pane of panes) pane.close();
			if (host.exitCode === null && host.signalCode === null) {
				const exited = once(host, "exit");
				host.kill("SIGKILL");
				await exited;
			}
			rmSync(root, { recursive: true, force: true });
		}
	},
);
