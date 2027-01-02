import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import { type SharedAttachment, SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { SessionLru } from "../../src/core/shared-session-lru.ts";
import { createHarness, type Harness } from "./harness.ts";

/** PORT-HARDEN (CHECK-SHARING-PORT REVIEW.md): idle-eviction findings F5, F6, F7. */

const TRANSCRIPT_BYTES = 10_000_000;

/** One synthetic session file of at least `TRANSCRIPT_BYTES`, written by the real SessionManager. */
interface WrittenSession {
	readonly file: string;
	readonly entries: SessionEntry[];
	readonly leaf: string;
	readonly sessionId: string;
}

function writeSession(root: string, cwd: string): WrittenSession {
	// Turns of one question and one answer, appended through the real SessionManager until the file is large enough.
	const manager = SessionManager.create(cwd, join(root, "s"));
	const file = manager.getSessionFile()!;
	const bytes = () => (existsSync(file) ? statSync(file).size : 0);
	for (let turn = 0; bytes() < TRANSCRIPT_BYTES; turn++) {
		const filler = "x".repeat(4000);
		manager.appendMessage({ role: "user", timestamp: Date.now(), content: `question ${turn} ${filler}` });
		manager.appendMessage(fauxAssistantMessage(`answer ${turn} ${filler}`));
	}
	const entries = manager.getEntries();
	return { file, entries, leaf: entries.at(-1)!.id, sessionId: manager.getSessionId() };
}

interface Loaded {
	sessionId: string;
	dispose: ReturnType<typeof vi.fn>;
	release: ReturnType<typeof vi.fn>;
}

describe("shared host idle eviction: close, lazy replay and reload custody", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	function setup(options: { file: string; cwd: string; maxLive?: number; gate?: Promise<void> }) {
		const loaded: Loaded[] = [];
		const lru = new SessionLru({
			maxLive: options.maxLive ?? 2,
			async load(sessionFile, context) {
				await options.gate;
				const open: Parameters<typeof createHarness>[0] = {
					cwd: context.cwd,
					sessionManager: SessionManager.open(sessionFile),
					settings: { compaction: { enabled: false } },
				};
				const harness: Harness = await createHarness(open);
				harness.setResponses([fauxAssistantMessage("ok")]);
				const dispose = vi.spyOn(harness.session, "dispose");
				const release = vi.fn(() => harness.cleanup());
				loaded.push({ sessionId: harness.session.sessionId, dispose, release });
				return { session: harness.session, release };
			},
		});
		const host = new SharedSessionHost();
		const cwd = options.cwd;
		const register = host.register({ clientId: "a", secret: "s", cwd, env: {}, open: lru.open(options.file) });
		const credentials = { clientId: "a", secret: "s" };
		return { host, lru, loaded, credentials, register };
	}

	it("a load in flight does not outlive the host close (F5)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-port-harden-f5-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		const { file } = writeSession(root, cwd);
		let openGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const { host, lru, loaded, credentials, register } = setup({ file, cwd, gate });
		await register;
		const attachment = host.attach(credentials);
		const prompting = attachment
			.prompt("hello")
			.catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
		let closed = false;
		const closing = host.close().then(() => {
			closed = true;
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 100));
			// The prompt was admitted: the close waits for its load, and that load is released, not leaked.
			expect(closed).toBe(false);
		} finally {
			openGate();
		}
		await closing;
		// The close drained the admitted prompt before it disposed the session, or refused it: either way it settled.
		const outcome = await prompting;
		expect(outcome === undefined || /closed/.test(outcome)).toBe(true);
		expect(lru.liveCount).toBe(0);
		expect(loaded).toHaveLength(1);
		// The pool disposes the loaded session once; the harness cleanup disposes it again, harmlessly.
		expect(loaded[0].dispose.mock.calls.length).toBeGreaterThanOrEqual(1);
		expect(loaded[0].release).toHaveBeenCalledTimes(1);
	});

	it("attaches an evicted session without reading its transcript (F6)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-port-harden-f6-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		const { file, entries, leaf, sessionId } = writeSession(root, cwd);
		const { host, lru, credentials, register } = setup({ file, cwd });
		await register;
		await lru.load(sessionId);
		expect(await lru.evictIdle()).toBe(1);

		// A cold attach reads the header and the file's stat, never the entries.
		chmodSync(file, 0o000);
		const durations: number[] = [];
		let cursor: string | undefined;
		try {
			for (let i = 0; i < 20; i++) {
				const started = performance.now();
				cursor = host.attach(credentials).detach();
				durations.push(performance.now() - started);
			}
		} finally {
			chmodSync(file, 0o600);
		}
		expect(cursor).toBe(leaf);
		durations.sort((x, y) => x - y);
		const median = durations[10];
		if (process.env.PI_PORT_HARDEN_EVIDENCE)
			writeFileSync(
				process.env.PI_PORT_HARDEN_EVIDENCE,
				`${JSON.stringify({ attach_ms_median: median, attach_ms: durations, bytes: statSync(file).size })}\n`,
			);
		// Reading 10 MB of entries costs tens of ms; a record lookup is far under that.
		expect(median).toBeLessThan(25);

		// Replay is still exact: with a cursor nothing is missed, and the full replay is every entry.
		const incremental = host.attach(credentials, { after: leaf });
		expect(incremental.missed).toEqual([]);
		incremental.detach();
		const full = host.attach(credentials);
		const missed = full.missed;
		full.detach();
		expect(missed).toHaveLength(entries.length);
		expect(missed.at(-1)?.id).toBe(leaf);
	}, 120_000);

	it("replays a session that was never loaded in this host from the file, without parsing it twice (F6)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-port-harden-f6b-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		const { file, entries, leaf } = writeSession(root, cwd);
		const { host, lru, credentials, register } = setup({ file, cwd });
		await register;
		// Cold from the start: the leaf and the count come from the file's index, the entries only on replay.
		const first = host.attach(credentials);
		expect(first.detach()).toBe(leaf);
		expect(host.attach(credentials).detach()).toBe(leaf);
		const replay = host.attach(credentials);
		const missed = replay.missed;
		replay.detach();
		expect(missed).toHaveLength(entries.length);
		expect(existsSync(`${file}.idx`)).toBe(true);
		expect(lru.liveCount).toBe(0);
	}, 120_000);

	function replacementSession(name: string) {
		const root = mkdtempSync(join(tmpdir(), `pi-port-harden-${name}-`));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const manager = SessionManager.create(root, join(root, "s"));
		manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage("answer"));
		return { root, manager, file: manager.getSessionFile()! };
	}

	it("refreshes a cold replay after a same-length replacement with the original mtime", async () => {
		const { root, manager, file } = replacementSession("replace");
		utimesSync(file, 1, 1);
		const { host, credentials, register } = setup({ file, cwd: root });
		await register;
		const before = host.attach(credentials).detach();
		expect(before).toBe(manager.getLeafId());
		const next = "z".repeat(before!.length);
		writeFileSync(`${file}.new`, readFileSync(file, "utf8").replaceAll(before!, next));
		utimesSync(`${file}.new`, 1, 1);
		renameSync(`${file}.new`, file);
		const after = host.attach(credentials);
		expect(after.missed.at(-1)?.id).toBe(next);
		expect(after.detach()).toBe(next);
	});

	it("does not replay a replacement transcript with a different session header", async () => {
		const { root, manager, file } = replacementSession("header");
		const { host, credentials, register } = setup({ file, cwd: root });
		await register;
		const pane = host.attach(credentials);
		expect(pane.missed.at(-1)?.id).toBe(manager.getLeafId());
		writeFileSync(`${file}.new`, readFileSync(file, "utf8").replace(manager.getSessionId(), randomUUID()));
		renameSync(`${file}.new`, file);
		expect(() => pane.messages(1)).toThrow(/session identity/i);
		expect(() => pane.missed).toThrow(/session identity/i);
	});

	it("refuses to reload a session whose file changed while it was evicted (F7)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-port-harden-f7-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "cwd");
		mkdirSync(cwd);
		// A short file is enough: one real session, evicted, then a second writer appends to it.
		const manager = SessionManager.create(cwd, join(root, "s"));
		manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage("answer"));
		const file = manager.getSessionFile()!;
		const { host, lru, loaded, credentials, register } = setup({ file, cwd });
		await register;
		const attachment: SharedAttachment = host.attach(credentials);
		await attachment.prompt("first");
		expect(await lru.evictIdle()).toBe(1);
		const lines = () => readFileSync(file, "utf8").trimEnd().split("\n");
		const written = lines().length;
		const last = JSON.parse(lines().at(-1)!) as SessionEntry;
		appendFileSync(file, `${JSON.stringify({ ...last, id: randomUUID() })}\n`);

		await expect(attachment.prompt("second")).rejects.toThrow(/changed on disk since it was evicted/);
		expect(lru.liveCount).toBe(0);
		expect(loaded).toHaveLength(1);
		expect(lines()).toHaveLength(written + 1);
	});
});
