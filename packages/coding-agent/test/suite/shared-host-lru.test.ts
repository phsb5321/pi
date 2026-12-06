import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import { type SharedAttachment, SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { SessionLru } from "../../src/core/shared-session-lru.ts";
import { createHarness, getMessageText } from "./harness.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const CLIENTS = 200;
const TRANSCRIPT_BYTES = 1_000_000;
const MiB = 1024 * 1024;

function hashEntries(entries: readonly SessionEntry[]): string {
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

async function settledHeapUsed(): Promise<number> {
	for (let i = 0; i < 3; i++) {
		// WeakRef targets survive until the current job ends; collect on a fresh turn.
		await new Promise((resolve) => setImmediate(resolve));
		gc();
	}
	return process.memoryUsage().heapUsed;
}

/** One synthetic 1 MB transcript, then `count` copies that differ only in their session id. */
function writeSessions(root: string, cwd: string, count: number): { files: string[]; entries: number } {
	const template = SessionManager.create(cwd, join(root, "template"));
	const filler = "x".repeat(4000);
	const file = template.getSessionFile()!;
	let turn = 0;
	// Pi writes the file at the first assistant message.
	while (!existsSync(file) || statSync(file).size < TRANSCRIPT_BYTES) {
		template.appendMessage({ role: "user", content: `question ${turn} ${filler}`, timestamp: Date.now() });
		template.appendMessage(fauxAssistantMessage(`answer ${turn} ${filler}`));
		turn++;
	}
	const [header, ...rest] = readFileSync(file, "utf8").split("\n");
	const files: string[] = [];
	mkdirSync(join(root, "sessions"));
	for (let i = 0; i < count; i++) {
		const file = join(root, "sessions", `s${i}.jsonl`);
		writeFileSync(file, [JSON.stringify({ ...JSON.parse(header), id: randomUUID() }), ...rest].join("\n"));
		files.push(file);
	}
	return { files, entries: template.getEntries().length };
}

describe("shared session host: idle sessions are evicted and reload losslessly", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup(count: number, maxLive: number) {
		const root = mkdtempSync(join(tmpdir(), "pi-shared-lru-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		const { files, entries } = writeSessions(root, cwd, count);
		const loaded: Array<WeakRef<object>> = [];
		const answers = new Map<string, FauxResponseStep[]>();
		const lru = new SessionLru({
			maxLive,
			async load(sessionFile, context) {
				const harness = await createHarness({
					cwd: context.cwd,
					sessionManager: SessionManager.open(sessionFile),
					// A 1 MB transcript exceeds the faux context window; compaction would consume responses.
					settings: { compaction: { enabled: false } },
				});
				harness.setResponses(answers.get(sessionFile) ?? [fauxAssistantMessage("ok")]);
				loaded.push(new WeakRef(harness.session), new WeakRef(harness.sessionManager));
				return { session: harness.session, release: () => harness.cleanup() };
			},
		});
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		for (let i = 0; i < count; i++) {
			await host.register({
				clientId: `c${i}`,
				secret: `secret-${i}`,
				cwd,
				env: { PATH: process.env.PATH },
				open: lru.open(files[i]),
			});
		}
		return { host, lru, files, entries, loaded, answers };
	}

	/** Attach the way a reconnecting pane does: read everything once, then keep only a cursor. */
	function attachLight(host: SharedSessionHost, i: number): { attachment: SharedAttachment; entries: SessionEntry[] } {
		const credentials = { clientId: `c${i}`, secret: `secret-${i}` };
		const full = host.attach(credentials);
		const entries = [...full.missed];
		const cursor = full.detach();
		const attachment = host.attach(credentials, { after: cursor });
		expect(attachment.missed).toEqual([]);
		return { attachment, entries };
	}

	it("keeps 200 idle attached sessions as records and answers one with its transcript intact", async () => {
		const baseline = await settledHeapUsed();
		const { host, lru, entries, loaded, answers, files } = await setup(CLIENTS, 4);
		expect(lru.liveCount).toBe(0);

		const attachments: SharedAttachment[] = [];
		const before: string[] = [];
		const grown: number[] = [];
		for (let i = 0; i < CLIENTS; i++) {
			const first = attachLight(host, i);
			expect(first.entries.length).toBe(entries);
			await first.attachment.prompt(`hello ${i}`);
			expect(lru.liveCount).toBeLessThanOrEqual(4);
			// Entries the pane would see now, read through the host while the session is live.
			first.attachment.detach();
			const again = attachLight(host, i);
			// One turn appends at least the user prompt and the answer.
			expect(again.entries.length).toBeGreaterThanOrEqual(entries + 2);
			grown.push(again.entries.length);
			before.push(hashEntries(again.entries));
			attachments.push(again.attachment);
		}
		expect(loaded.length).toBe(2 * CLIENTS);

		// Everyone goes idle.
		expect(await lru.evictIdle()).toBeGreaterThan(0);
		expect(lru.liveCount).toBe(0);
		const heapIdle = await settledHeapUsed();
		const alive = loaded.filter((ref) => ref.deref() !== undefined).length;
		expect(alive).toBe(0);
		// 200 transcripts of 1 MB stay on disk; the host keeps records, not transcripts.
		expect((heapIdle - baseline) / MiB).toBeLessThan(32);
		const record = lru.record(attachments[137].sessionId);
		expect(record?.live).toBe(false);
		expect(record?.entryCount).toBe(grown[137]);
		expect(record?.lastScreen).toContain("ok");

		// Input to one pane: it answers, and its transcript is what it was before eviction.
		const k = 137;
		answers.set(files[k], [fauxAssistantMessage("answer after reload")]);
		const events: AgentSessionEvent[] = [];
		attachments[k].subscribe((event) => events.push(event));
		await attachments[k].prompt("are you there");
		expect(lru.liveCount).toBe(1);
		const answered = events
			.filter((event) => event.type === "message_end")
			.map((event) => getMessageText(event.message));
		expect(answered).toContain("answer after reload");
		attachments[k].detach();
		const after = attachLight(host, k).entries;
		expect(after.length).toBeGreaterThanOrEqual(grown[k] + 2);
		expect(hashEntries(after.slice(0, grown[k]))).toBe(before[k]);
		// The new turn hangs off the last entry written before eviction.
		expect(after[grown[k]].parentId).toBe(after[grown[k] - 1].id);
	}, 300_000);

	it("never evicts a session in the middle of a turn", async () => {
		const { host, lru, answers, files } = await setup(2, 4);
		let reached!: () => void;
		const reachedProvider = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		answers.set(files[0], [
			fauxAssistantMessage("warm"),
			async () => {
				reached();
				await gate;
				return fauxAssistantMessage("slow");
			},
		]);
		const { attachment } = attachLight(host, 0);
		await attachment.prompt("warm");
		const running = attachment.prompt("slow");
		await reachedProvider;

		expect(await lru.evictIdle()).toBe(0);
		expect(lru.liveCount).toBe(1);
		release();
		await running;
		expect(await lru.evictIdle()).toBe(1);
		expect(lru.liveCount).toBe(0);
	});

	it("keeps a session live while its entries are not yet on disk", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-shared-lru-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		// A new session writes nothing until its first assistant message.
		const fresh = SessionManager.create(root, join(root, "s"));
		fresh.appendMessage({ role: "user", content: "pending", timestamp: Date.now() });
		const file = fresh.getSessionFile()!;
		writeFileSync(file, `${JSON.stringify(fresh.getHeader())}\n`);
		const lru = new SessionLru({
			maxLive: 1,
			async load(sessionFile, context) {
				const harness = await createHarness({ cwd: context.cwd, sessionManager: fresh });
				expect(sessionFile).toBe(file);
				return { session: harness.session, release: () => harness.cleanup() };
			},
		});
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		await host.register({ clientId: "a", secret: "s", cwd: root, env: {}, open: lru.open(file) });
		const attachment = host.attach({ clientId: "a", secret: "s" });
		attachment.subscribe(() => {});
		await lru.load(attachment.sessionId);
		expect(lru.liveCount).toBe(1);
		expect(await lru.evictIdle()).toBe(0);
		expect(lru.liveCount).toBe(1);
	});
});
