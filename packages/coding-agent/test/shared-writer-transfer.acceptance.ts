// P08 native adapter acceptance using independent Node engine processes and one private journal.
import assert from "node:assert/strict";
import { type ChildProcess, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const timestamp = "2026-01-01T00:00:00Z";
const draftText = "unfinished é 🐏\nsecond line  ";
const draft = Buffer.from(draftText).toString("base64");
const worker = fileURLToPath(new URL("./shared-writer-transfer.worker.ts", import.meta.url));
const flock = process.env.PI_TEST_FLOCK!;
const truePath = process.env.P08_TRUE!;

type Reply = { ok: true; value?: unknown } | { ok: false; error: string };
async function receive(child: ChildProcess): Promise<Reply> {
	const reply = await new Promise<Reply>((resolve, reject) => {
		const onExit = (code: number | null, signal: string | null) => {
			child.off("message", onMessage);
			reject(new Error(`fixture child exited ${code ?? signal}`));
		};
		const onMessage = (message: Reply) => {
			child.off("exit", onExit);
			resolve(message);
		};
		child.once("exit", onExit);
		child.once("message", onMessage);
	});
	return reply;
}

function fixture(t: TestContext) {
	const dir = mkdtempSync("/tmp/p08.");
	const file = join(dir, "seat.jsonl");
	const seed = [
		{ type: "session", version: 3, id: "p08-session", timestamp, cwd: dir },
		{ type: "model_change", id: "model", parentId: null, timestamp, provider: "p08-provider", modelId: "p08-model" },
		{ type: "thinking_level_change", id: "effort", parentId: "model", timestamp, thinkingLevel: "high" },
		{
			type: "message",
			id: "seed",
			parentId: "effort",
			timestamp,
			message: { role: "user", content: [{ type: "text", text: "synthetic history only" }], timestamp: 1 },
		},
	];
	writeFileSync(file, `${seed.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	const inode = statSync(file, { bigint: true });
	const contention = () => spawnSync(flock, ["-xn", "-E", "73", file, truePath], { timeout: 2000 }).status;
	function phase() {
		const db = new DatabaseSync(join(dir, "host.sqlite"), { readOnly: true });
		try {
			return db.prepare("SELECT phase FROM shared_writer_transfer_v1 WHERE session_id='p08-session'").get()?.phase;
		} finally {
			db.close();
		}
	}
	async function start(owner: string) {
		const child = fork(worker, [dir, owner], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
		t.after(async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const exit = once(child, "exit");
			child.kill("SIGTERM");
			await exit;
		});
		const ready = await receive(child);
		assert.deepEqual(ready, { ok: true, value: child.pid });
		return {
			pid: child.pid,
			async request(op: string, mode?: string, input = draft): Promise<Reply> {
				const reply = receive(child);
				child.send({ op, draft: input, mode });
				return reply;
			},
			async kill() {
				const exit = once(child, "exit");
				child.kill("SIGKILL");
				assert.deepEqual(await exit, [null, "SIGKILL"]);
			},
			connect(token: unknown) {
				const socket = createConnection(join(dir, `${owner}-${child.pid}.sock`));
				socket.once("connect", () => socket.write(`${JSON.stringify({ type: "shared_rpc_attach", token })}\n`));
				t.after(() => socket.destroy());
				return socket;
			},
		};
	}
	return { start, file, dir, inode, phase, contention };
}

function value(reply: Reply): unknown {
	assert.equal(reply.ok, true, reply.ok ? undefined : reply.error);
	if (reply.ok) return reply.value;
}
function refused(reply: Reply, expected: RegExp): void {
	assert.equal(reply.ok, false);
	if (!reply.ok) assert.match(reply.error, expected);
}

test(
	"disconnect retains writer; explicit flush hands exact non-tip branch and draft to a unique process",
	{ timeout: 12000 },
	async (t) => {
		const f = fixture(t);
		const old = await f.start("incumbent");
		value(await old.request("open"));
		const token = value(await old.request("grant"));
		const peer = old.connect(token);
		const frames = createInterface({ input: peer });
		const [bound] = await once(frames, "line");
		assert.deepEqual(JSON.parse(bound), { type: "shared_rpc_socket_bound", sessionId: "p08-session" });
		const closed = once(peer, "close");
		peer.end();
		await closed;
		const successor = await f.start("successor");
		assert.notEqual(successor.pid, old.pid);
		assert.equal(f.phase(), "incumbent");
		assert.equal(f.contention(), 73);
		refused(await successor.request("acquire"), /writer already owned/);
		value(await old.request("append"));
		value(await old.request("select"));
		const prefix = readFileSync(f.file);
		const unused = value(await old.request("grant"));
		value(await old.request("release"));
		assert.equal(readFileSync(join(f.dir, "flush-proof"), "utf8"), "73");
		assert.equal(f.phase(), "released");
		assert.equal(f.contention(), 0);
		const stale = old.connect(unused);
		let staleBytes = 0;
		stale.on("data", (data) => {
			staleBytes += data.length;
		});
		await once(stale, "close");
		assert.equal(staleBytes, 0);
		refused(await old.request("acquire"), /successor refused/);
		refused(await old.request("open"), /incumbent already recorded/);
		refused(await old.request("append"), /custody is not active/);
		refused(await old.request("release"), /stale incumbent refused/);
		refused(await successor.request("acquire", "wrong-pane"), /native route mismatch/);
		refused(await successor.request("acquire", "wrong-model"), /checkpoint mismatch/);
		refused(await successor.request("acquire", "wrong-effort"), /checkpoint mismatch/);
		refused(
			await successor.request("acquire", undefined, Buffer.from(draftText.trimEnd()).toString("base64")),
			/checkpoint mismatch/,
		);
		assert.equal(f.phase(), "released");
		assert.deepEqual(readFileSync(f.file), prefix);
		const next = value(await successor.request("acquire"));
		assert.deepEqual(next, {
			pid: successor.pid,
			sid: "p08-session",
			leaf: "seed",
			branch: ["model", "effort", "seed"],
			model: "p08-model",
			effort: "high",
		});
		assert.deepEqual(readFileSync(f.file), prefix);
		const end = statSync(f.file, { bigint: true });
		assert.deepEqual([end.dev, end.ino], [f.inode.dev, f.inode.ino]);
		assert.equal(f.contention(), 73);
		const contender = await f.start("successor");
		refused(await contender.request("acquire"), /writer already owned/);
		value(await successor.request("append"));
		const after = readFileSync(f.file);
		assert.deepEqual(after.subarray(0, prefix.length), prefix);
		const appended = JSON.parse(after.subarray(prefix.length).toString());
		assert.equal(appended.parentId, "seed");
		assert.equal(appended.data, "successor");
		value(await successor.request("close"));
		assert.equal(f.contention(), 0);
		assert.equal(f.phase(), "acquired");
		refused(await successor.request("acquire"), /reconcile without replay/);
		assert.deepEqual(readFileSync(f.file), after);
	},
);

test(
	"incumbent crash without explicit release never authorizes successor or stale restart",
	{ timeout: 12000 },
	async (t) => {
		const f = fixture(t);
		const old = await f.start("incumbent");
		value(await old.request("open"));
		const prefix = readFileSync(f.file);
		assert.equal(f.contention(), 73);
		await old.kill();
		assert.equal(f.contention(), 0);
		assert.equal(f.phase(), "incumbent");
		const successor = await f.start("successor");
		refused(await successor.request("acquire"), /reconcile without replay/);
		const restart = await f.start("incumbent");
		refused(await restart.request("open"), /incumbent already recorded/);
		assert.deepEqual(readFileSync(f.file), prefix);
	},
);

test("crash after flush and kernel unlock, before released commit, holds", { timeout: 12000 }, async (t) => {
	const f = fixture(t);
	const old = await f.start("incumbent");
	value(await old.request("open"));
	value(await old.request("append"));
	const prefix = readFileSync(f.file);
	await assert.rejects(old.request("release", "crash-released-ack"), /SIGKILL/);
	assert.equal(f.phase(), "releasing");
	assert.equal(readFileSync(join(f.dir, "flush-proof"), "utf8"), "73");
	assert.equal(f.contention(), 0);
	const successor = await f.start("successor");
	refused(await successor.request("acquire"), /reconcile without replay/);
	assert.deepEqual(readFileSync(f.file), prefix);
});

for (const [mode, phase] of [
	["crash-acquiring", "acquiring"],
	["crash-acquired-ack", "acquired"],
]) {
	test(`successor crash in ${phase} holds without re-acquisition`, { timeout: 12000 }, async (t) => {
		const f = fixture(t);
		const old = await f.start("incumbent");
		value(await old.request("open"));
		value(await old.request("release"));
		const prefix = readFileSync(f.file);
		const successor = await f.start("successor");
		await assert.rejects(successor.request("acquire", mode), /SIGKILL/);
		assert.equal(f.phase(), phase);
		assert.equal(f.contention(), 0);
		const retry = await f.start("successor");
		refused(await retry.request("acquire"), /reconcile without replay/);
		assert.deepEqual(readFileSync(f.file), prefix);
	});
}

test("unresolved existing prompt journal holds the incumbent before release", { timeout: 12000 }, async (t) => {
	const f = fixture(t);
	const old = await f.start("incumbent");
	value(await old.request("open"));
	const prefix = readFileSync(f.file);
	value(await old.request("unsettled"));
	refused(await old.request("release"), /prompt-effect reconciliation/);
	assert.equal(f.phase(), "incumbent");
	assert.equal(f.contention(), 73);
	assert.deepEqual(readFileSync(f.file), prefix);
});
