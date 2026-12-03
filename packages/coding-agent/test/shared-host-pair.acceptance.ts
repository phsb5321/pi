import assert from "node:assert/strict";
import { type ChildProcess, fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Reply = { ok: true; value?: string | number } | { ok: false; error: string };
async function receive(child: ChildProcess): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const onExit = (code: number | null, signal: string | null) => {
			child.off("message", onMessage);
			reject(new Error(String(code ?? signal)));
		};
		const onMessage = (message: Reply) => {
			child.off("exit", onExit);
			resolve(message);
		};
		child.once("exit", onExit);
		child.once("message", onMessage);
	});
}
function value(reply: Reply) {
	if (!reply.ok) assert.fail(reply.error);
	return reply.value;
}
function refused(reply: Reply, pattern: RegExp) {
	if (reply.ok) assert.fail("operation unexpectedly accepted");
	assert.match(reply.error, pattern);
}
async function until(predicate: () => boolean) {
	for (let i = 0; i < 100; i++) {
		if (predicate()) return;
		await setTimeout(30);
	}
	assert.fail("fixture deadline exceeded");
}

test(
	"ENTRY + exact P08: frozen draft and leaf, competing writer, lost reply, refused reopen",
	{ timeout: 27000 },
	async (t) => {
		const dir = mkdtempSync("/tmp/pi-pair.");
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const service = join(dir, "service");
		mkdirSync(service, { mode: 0o700 });
		const socketPath = join(service, "host.sock");
		const journalPath = join(service, "prompt-effects.sqlite");
		const transcript = join(dir, "seat.jsonl");
		const draftPath = join(dir, "draft");
		const effects = join(dir, "effects");
		const draft = Buffer.from("unfinished é 🐏\nnext line  ");
		const timestamp = "2026-01-01T00:00:00Z";
		const rows = [
			{ type: "session", version: 3, id: "pair-session", cwd: dir, timestamp },
			{
				type: "model_change",
				id: "model",
				parentId: null,
				timestamp,
				provider: "pair-fixture",
				modelId: "fixture-model",
			},
			{ type: "thinking_level_change", id: "effort", parentId: "model", timestamp, thinkingLevel: "high" },
			{
				type: "message",
				id: "leaf",
				parentId: "effort",
				timestamp,
				message: { role: "user", timestamp: 1, content: [{ type: "text", text: "synthetic frozen branch" }] },
			},
		];
		const original = Buffer.from(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
		writeFileSync(transcript, original);
		writeFileSync(draftPath, draft);
		const inode = statSync(transcript, { bigint: true });
		const lock = () =>
			spawnSync(process.env.PI_TEST_FLOCK!, ["-xn", "-E", "73", transcript, process.env.P08_TRUE!], {
				timeout: 2000,
			}).status;
		function query(sql: string) {
			const db = new DatabaseSync(journalPath, { readOnly: true });
			try {
				return db.prepare(sql).get();
			} finally {
				db.close();
			}
		}
		const kids = new Set<ChildProcess>();
		t.after(async () => {
			for (const kid of kids)
				if (kid.exitCode === null && kid.signalCode === null) {
					const done = once(kid, "exit");
					kid.kill("SIGKILL");
					await done;
				}
		});
		async function launch(mode = "managed") {
			const preload = fileURLToPath(new URL("./shared-host-pair.preload.ts", import.meta.url));
			const entry = fileURLToPath(new URL("../src/shared-host-daemon.ts", import.meta.url));
			const resolver = fileURLToPath(new URL("../src/experimental/source-resolver.ts", import.meta.url));
			const child = fork(entry, [], {
				execArgv: ["--import", resolver, "--import", preload],
				env: { ...process.env, PAIR_DIRECTORY: service, PAIR_MODE: mode },
				stdio: ["ignore", "inherit", "inherit", "ipc"],
			});
			kids.add(child);
			assert.equal(value(await receive(child)), child.pid);
			return {
				async request(op: string) {
					const reply = receive(child);
					child.send(op);
					return reply;
				},
				async stop(signal: NodeJS.Signals = "SIGTERM") {
					const done = once(child, "exit");
					child.kill(signal);
					assert.deepEqual(await done, signal === "SIGKILL" ? [null, signal] : [0, null]);
				},
			};
		}
		const inc = await launch();
		refused(await inc.request("ordinary"), /requires the writer transfer port/);
		value(await inc.request("incumbent"));
		assert.equal(lock(), 73, "independent competing writer was refused");
		value(await inc.request("release"));
		assert.equal(lock(), 0);
		await inc.stop();

		const next = await launch();
		writeFileSync(draftPath, Buffer.concat([draft, Buffer.from("x")]));
		refused(await next.request("successor"), /checkpoint mismatch/);
		writeFileSync(draftPath, draft);
		value(await next.request("successor"));
		assert.equal(lock(), 73);
		assert.equal(statSync(transcript, { bigint: true }).ino, inode.ino);
		assert.equal(statSync(transcript, { bigint: true }).dev, inode.dev);
		assert.deepEqual(readFileSync(transcript), original);
		assert.deepEqual(readFileSync(draftPath), draft);
		const row = query("SELECT phase,leaf_id,checkpoint FROM shared_writer_transfer_v1");
		assert.equal(row?.phase, "acquired");
		assert.equal(row?.leaf_id, "leaf");
		assert.deepEqual(JSON.parse(String(row?.checkpoint)).slice(4), [
			sha(original),
			"leaf",
			"pair-fixture",
			"fixture-model",
			"high",
			draft.length,
			sha(draft),
		]);
		refused(await next.request("grant"), /native editor resync required/);
		value(await next.request("resync"));
		const token = value(await next.request("grant"));
		const peer = createConnection(socketPath);
		t.after(() => peer.destroy());
		const lines = createInterface({ input: peer });
		const input = lines[Symbol.asyncIterator]();
		await once(peer, "connect");
		peer.write(`${JSON.stringify({ type: "shared_rpc_attach", token })}\n`);
		const bound = await input.next();
		assert.deepEqual(JSON.parse(bound.value), { type: "shared_rpc_socket_bound", sessionId: "pair-session" });
		// Discard the response path after submission; only the journal and effect counter establish what happened.
		lines.close();
		peer.write(`${JSON.stringify({ type: "prompt", id: "lost-ack", message: "one authorized fixture turn" })}\n`);
		await until(() => existsSync(effects) && readFileSync(effects, "utf8") === "fixture effect\n");
		await next.stop("SIGKILL");
		assert.equal(lock(), 0);
		const attempt = query("SELECT state, before_leaf FROM shared_prompt_effects_v1 WHERE request_id='lost-ack'");
		assert.equal(attempt?.before_leaf, "leaf");
		assert.ok(attempt?.state === "attempted" || attempt?.state === "preflight_ack");
		// The dead test child cannot clean up its socket. Remove only its socket in this disposable fixture.
		if (existsSync(socketPath)) rmSync(socketPath);
		const reopened = await launch();
		refused(await reopened.request("successor"), /release not available/);
		refused(await reopened.request("ordinary"), /requires the writer transfer port/);
		await reopened.stop();
		const downgraded = await launch("ordinary");
		refused(await downgraded.request("ordinary"), /Managed transcript cannot use ordinary reopen/);
		await downgraded.stop();
		assert.equal(readFileSync(effects, "utf8"), "fixture effect\n");
		assert.equal(query("SELECT count(*) AS n FROM shared_prompt_effects_v1")?.n, 1);
		const appended = readFileSync(transcript);
		assert.deepEqual(appended.subarray(0, original.length), original);
		const extra = appended
			.subarray(original.length)
			.toString("utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const newUsers = extra.filter((entry) => entry.type === "message" && entry.message.role === "user");
		assert.equal(newUsers.length, 1);
		const byId = new Map(extra.map((entry) => [entry.id, entry]));
		let parent = newUsers[0].parentId;
		for (let i = 0; parent !== "leaf" && i < extra.length; i++) {
			const entry = byId.get(parent);
			// Pi may persist a fresh system prompt before the next user message.
			assert.equal(entry?.type, "message");
			assert.equal(entry.message.role, "system");
			parent = entry.parentId;
		}
		assert.equal(parent, "leaf");
		assert.deepEqual(readFileSync(draftPath), draft);
		console.log(
			JSON.stringify({
				leaf: row.leaf_id,
				draftSha256: sha(draft),
				originalSha256: sha(original),
				inodeUnchanged: true,
				contenderExit: 73,
				preReopenState: attempt.state,
				effects: 1,
				fallbackBlocked: true,
			}),
		);
	},
);
