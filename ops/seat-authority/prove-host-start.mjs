/**
 * Process-level proof for `desktop-seat-authority.mjs`: the real host entry, preloaded the way
 * `pi shared-host --authority <module>` preloads it, over a real Unix socket.
 *
 * Proves, with no pane, no real seat, no credential and no provider call:
 *  - the host refuses to start without the preload (exit 64);
 *  - with the preload it starts and answers `status`;
 *  - an open for a seat the launcher's records do not name is refused by the authority;
 *  - an open for a recorded seat is admitted and issues a one-use grant (mode 0600).
 *
 * Bounded fixtures: a temp sessions dir, a temp socket dir, a temp records dir, `--faux`.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = "/home/notroot/.gitbutler-worktrees/pi-upstream/seat-authority";
const ENTRY = `${ROOT}/packages/coding-agent/dist/shared-pilot-host.js`;
const MODULE = `${ROOT}/ops/seat-authority/desktop-seat-authority.mjs`;
const results = [];
const check = (name, ok, detail) => {
	results.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const root = mkdtempSync(join(tmpdir(), "seat-host-"));
const sessions = join(root, "sessions");
const socketDir = join(root, "sock");
const agentDir = join(root, "agent");
const records = join(root, "records");
const cwd = join(root, "cwd");
for (const dir of [sessions, socketDir, agentDir, records, cwd]) mkdirSync(dir, { recursive: true });
const recordedFile = join(sessions, "2026-12-08T00-00-00-000Z_seat-a.jsonl");
const unrecordedFile = join(sessions, "2026-12-08T00-00-00-000Z_seat-none.jsonl");
writeFileSync(
	join(records, "seat-a.json"),
	JSON.stringify({ v: 1, origin: "proof", runId: "run-a", paneId: "p-a", cwd, sessionId: "sid-a", sessionFile: recordedFile, model: "faux/echo", thinking: "high" }),
);
const args = ["--sessions", sessions, "--socket-dir", socketDir, "--agent-dir", agentDir, "--extensions", "builtin", "--faux"];

function control(socketPath, line) {
	return new Promise((resolve, reject) => {
		// Write without half-closing: a slow open (a recorded seat builds a session) replies after the
		// client's FIN would already have ended the server side.
		const socket = connect(socketPath, () => socket.write(`${line}\n`));
		let out = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(out.trim());
		};
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			out += chunk;
			if (out.includes("\n")) finish();
		});
		socket.on("close", finish);
		socket.on("error", (error) => {
			if (!settled) {
				settled = true;
				reject(error);
			}
		});
	});
}

// --- without the preload: the host must refuse -----------------------------------------------
{
	const child = spawn(process.execPath, [ENTRY, ...args], { stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	child.stdout.on("data", (c) => (out += c));
	child.stderr.on("data", (c) => (out += c));
	const code = await new Promise((resolve) => child.on("exit", resolve));
	check("without the preload the host refuses to start", code === 64 && out.includes("no owner authority is configured"), `exit ${code}: ${out.trim().split("\n")[0]}`);
}

// --- with the preload ------------------------------------------------------------------------
const child = spawn(process.execPath, ["--import", MODULE, ENTRY, ...args], {
	env: { ...process.env, PI_SEAT_RECORDS_DIR: records },
	stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (c) => (log += c));
child.stderr.on("data", (c) => (log += c));
const exited = new Promise((resolve) => child.on("exit", resolve));
const socketPath = join(socketDir, "host.sock");
for (let i = 0; i < 100 && !log.includes("ready pid"); i++) await delay(100);
check("with the preload the host starts and reports ready", log.includes("listening") && log.includes("ready pid"), log.trim().split("\n").slice(-1)[0]);

const status = await control(socketPath, "status").catch((error) => `ERROR ${error.message}`);
let statusOk = false;
try {
	statusOk = Array.isArray(JSON.parse(status).seats);
} catch {
	statusOk = false;
}
check("the host answers a status call", statusOk, status.slice(0, 120));

const open = (file, model) =>
	control(socketPath, `open ${JSON.stringify({ sessionFile: file, cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, model })}`);

const refused = await open(unrecordedFile, "faux/echo").catch((error) => `ERROR ${error.message}`);
check("an open for a seat the launcher does not record is refused", refused.startsWith("refused") && refused.includes("no owner binding"), refused.slice(0, 140));

const admitted = await open(recordedFile, "faux/echo:high").catch((error) => `ERROR ${error.message}`);
const grantFile = admitted.startsWith("ok ") ? admitted.slice(3) : "";
let mode = "";
try {
	mode = (statSync(grantFile).mode & 0o777).toString(8);
} catch {
	mode = "missing";
}
check("an open for a recorded seat is admitted and issues a 0600 grant", admitted.startsWith("ok ") && mode === "600", `${admitted.slice(0, 90)} mode=${mode}`);

const crossSeat = await open(recordedFile, "faux2/echo:off").catch((error) => `ERROR ${error.message}`);
check("the same seat asking for another assignment is refused", crossSeat.startsWith("refused"), crossSeat.slice(0, 140));

child.kill("SIGTERM");
const code = await exited;
check("the host stops on SIGTERM", code === 0, `exit ${code}`);

const failed = results.filter((r) => !r.ok);
console.log("");
console.log(JSON.stringify({ total: results.length, failed: failed.length, failures: failed.map((r) => r.name) }, null, 1));
process.exitCode = failed.length === 0 ? 0 : 1;
