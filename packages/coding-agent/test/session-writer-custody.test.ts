import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { OWNED_TRANSCRIPT_PAGE_BYTES, SessionWriterCustody } from "../src/core/session-writer-custody.ts";
import { testFlockPath } from "./flock-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "pi-writer-custody-"));
const flockPath = process.platform === "linux" ? testFlockPath() : "";
function fixture(name: string) {
	const cwd = join(root, name);
	mkdirSync(cwd);
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
	const path = manager.getSessionFile()!;
	return { path, cwd, id: manager.getSessionId(), bytes: readFileSync(path) };
}
describe.skipIf(process.platform !== "linux")("cooperative cross-process transcript custody", () => {
	it("retains the lock after the acquiring helper exits and releases without a resident helper", () => {
		const f = fixture("contended");
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		try {
			expect(() => SessionWriterCustody.acquire(f.path, flockPath)).toThrow("already owned");
			expect(
				spawnSync(flockPath, ["--nonblock", "--conflict-exit-code", "73", f.path, "/bin/sh", "-c", "exit 0"])
					.status,
			).toBe(73);
			const alias = join(f.cwd, "alias.jsonl");
			symlinkSync(f.path, alias);
			expect(() => SessionWriterCustody.acquire(alias, flockPath)).toThrow("already owned");
		} finally {
			a.release();
		}
		a.release();
		const b = SessionWriterCustody.acquire(f.path, flockPath);
		b.release();
		expect(readFileSync(f.path)).toEqual(f.bytes);
	});
	it("guards the actual append path and refuses stale manager writes and session replacement", () => {
		const f = fixture("append");
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		const manager = SessionManager.openWithWriterCustody(a, f.id);
		try {
			expect(manager.isPersisted()).toBe(true);
			expect(manager.getSessionDir()).toBe(dirname(realpathSync(f.path)));
			manager.appendMessage({ role: "user", content: "accepted append", timestamp: 2 });
			expect(readFileSync(f.path).subarray(0, f.bytes.length)).toEqual(f.bytes);
			expect(() => manager.newSession()).toThrow("explicit writer-custody handoff");
			expect(() => manager.setSessionFile(f.path)).toThrow("explicit writer-custody handoff");
			expect(() => manager.createBranchedSession(manager.getLeafId()!)).toThrow("explicit writer-custody handoff");
		} finally {
			a.release();
		}
		const end = readFileSync(f.path);
		const leaf = manager.getLeafId();
		expect(() => manager.appendMessage({ role: "user", content: "stale writer", timestamp: 3 })).toThrow(
			"not active",
		);
		expect(manager.getLeafId()).toBe(leaf);
		expect(readFileSync(f.path)).toEqual(end);
	});
	it("refuses a replaced inode without appending to the replacement or the old transcript", () => {
		const f = fixture("replaced");
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		const manager = SessionManager.openWithWriterCustody(a, f.id);
		const old = `${f.path}.retained`;
		try {
			renameSync(f.path, old);
			writeFileSync(f.path, f.bytes);
			expect(() => manager.appendMessage({ role: "user", content: "must not write", timestamp: 2 })).toThrow(
				"identity changed",
			);
			expect(readFileSync(f.path)).toEqual(f.bytes);
			expect(readFileSync(old)).toEqual(f.bytes);
		} finally {
			a.release();
		}
	});
	it("rejects hard links, empty or incomplete files and mismatched session identity without repair", () => {
		const f = fixture("invalid");
		linkSync(f.path, `${f.path}.link`);
		expect(() => SessionWriterCustody.acquire(f.path, flockPath)).toThrow("hard links");
		const empty = join(f.cwd, "empty.jsonl");
		writeFileSync(empty, "");
		expect(() => SessionWriterCustody.acquire(empty, flockPath)).toThrow("nonempty");
		const torn = join(f.cwd, "torn.jsonl");
		writeFileSync(torn, f.bytes.subarray(0, -1));
		expect(() => SessionWriterCustody.acquire(torn, flockPath)).toThrow("requires repair");
		expect(readFileSync(torn)).toEqual(f.bytes.subarray(0, -1));
		const g = fixture("wrong-identity");
		const a = SessionWriterCustody.acquire(g.path, flockPath);
		try {
			expect(() => SessionManager.openWithWriterCustody(a, "wrong-id")).toThrow("header/version");
		} finally {
			a.release();
		}
		expect(readFileSync(g.path)).toEqual(g.bytes);
	});
	it("releases the kernel lock when a disposable owner process exits without cleanup", () => {
		const f = fixture("process-exit");
		const moduleUrl = new URL("../src/core/session-writer-custody.ts", import.meta.url).href;
		const child = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--input-type=module",
				"-e",
				`import {SessionWriterCustody} from ${JSON.stringify(moduleUrl)}; SessionWriterCustody.acquire(process.argv[1],process.argv[2]); process.exit(0);`,
				f.path,
				flockPath,
			],
			{ encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
		);
		expect(child.status, child.stderr).toBe(0);
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		a.release();
		expect(readFileSync(f.path)).toEqual(f.bytes);
	});

	it("does not let two managers consume the same writer custody", () => {
		const f = fixture("single-manager");
		const lease = SessionWriterCustody.acquire(f.path, flockPath);
		try {
			SessionManager.openWithWriterCustody(lease, f.id);
			expect(() => SessionManager.openWithWriterCustody(lease, f.id)).toThrow("already bound");
		} finally {
			lease.release();
		}
		expect(readFileSync(f.path)).toEqual(f.bytes);
	});
	it("checks the actual final byte after lock acquisition, not the pre-lock file size", () => {
		const f = fixture("post-lock-tail");
		const helper = join(f.cwd, "fixture-flock");
		// Test-only wrapper models the last incomplete write landing between stat and lock.
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		writeFileSync(helper, `#!/bin/sh\n${quote(flockPath)} "$@" || exit $?\nprintf x >&3\n`, { mode: 0o700 });
		chmodSync(helper, 0o700);
		let acquired: SessionWriterCustody | undefined;
		try {
			expect(() => {
				acquired = SessionWriterCustody.acquire(f.path, helper);
			}).toThrow("requires repair");
		} finally {
			acquired?.release();
		}
		expect(readFileSync(f.path)).toEqual(Buffer.concat([f.bytes, Buffer.from("x")]));
	});

	it("owned snapshot rejects a same-size external rewrite before reading or appending", () => {
		const f = fixture("same-size-rewrite");
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		try {
			const replacement = Buffer.from(f.bytes.toString("utf8").replace("fixture", "rewrite"));
			expect(replacement.length).toBe(f.bytes.length);
			expect(replacement).not.toEqual(f.bytes);
			writeFileSync(f.path, replacement);
			utimesSync(f.path, 100, 100);
			expect(() => SessionManager.openWithWriterCustody(a, f.id)).toThrow("metadata changed");
			expect(() => a.append('{"stale":true}\n')).toThrow("metadata changed");
			expect(readFileSync(f.path)).toEqual(replacement);
		} finally {
			a.release();
		}
	});

	it("owned snapshot refuses complete malformed lines without modifying the transcript", () => {
		const f = fixture("malformed-owned");
		appendFileSync(f.path, "{broken-json}\n");
		const bytes = readFileSync(f.path);
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		try {
			expect(() => SessionManager.openWithWriterCustody(a, f.id)).toThrow("requires repair");
			expect(readFileSync(f.path)).toEqual(bytes);
		} finally {
			a.release();
		}
	});

	it("owned snapshot bypasses legacy path opening and preserves long Unicode history and appends", () => {
		const f = fixture("descriptor-only");
		const ordinary = SessionManager.open(f.path);
		ordinary.appendMessage({ role: "user", content: "é🙂".repeat(180000), timestamp: 2 });
		const bytes = readFileSync(f.path);
		const expected = ordinary.getEntries();
		const a = SessionWriterCustody.acquire(f.path, flockPath);
		const spy = vi.spyOn(SessionManager, "open").mockImplementation(() => {
			throw new Error("legacy path open is forbidden");
		});
		try {
			const owned = SessionManager.openWithWriterCustody(a, f.id);
			expect(owned.getEntries()).toEqual(expected);
			owned.appendMessage({ role: "user", content: "append 🙂", timestamp: 3 });
			expect(readFileSync(f.path).subarray(0, bytes.length)).toEqual(bytes);
			a.assertHeld();
		} finally {
			spy.mockRestore();
			a.release();
		}
	});

	it.each(["wrong-id", "wrong-version", "missing-cwd"])(
		"rejects owned header %s before decoding the transcript body",
		(kind) => {
			const f = fixture(`early-header-${kind}`);
			const [headerLine, ...rest] = f.bytes.toString("utf8").trimEnd().split("\n");
			const header = JSON.parse(headerLine);
			if (kind === "wrong-version") header.version = 1;
			if (kind === "missing-cwd") delete header.cwd;
			const marker = "owned-header-large-body-marker";
			const body = JSON.stringify({
				type: "message",
				id: "body",
				parentId: null,
				timestamp: "2026-12-01T00:00:00.000Z",
				message: { role: "user", content: marker + "x".repeat(1024 * 1024), timestamp: 2 },
			});
			writeFileSync(f.path, [JSON.stringify(header), ...rest, body, ""].join("\n"));
			const bytes = readFileSync(f.path);
			const lease = SessionWriterCustody.acquire(f.path, flockPath);
			const parse = vi.spyOn(JSON, "parse");
			let decodedBody = false;
			try {
				expect(() => SessionManager.openWithWriterCustody(lease, kind === "wrong-id" ? "wrong-id" : f.id)).toThrow(
					kind === "missing-cwd" ? "Transcript cwd" : "header/version",
				);
				decodedBody = parse.mock.calls.some(([line]) => line.includes(marker));
			} finally {
				parse.mockRestore();
				lease.release();
			}
			expect(decodedBody).toBe(false);
			expect(readFileSync(f.path)).toEqual(bytes);
		},
	);
});

describe.skipIf(process.platform !== "linux")("owned transcript history paging", () => {
	it("reconstructs exact original bytes in bounded pages and invalidates old revisions", () => {
		const f = fixture("paged-history");
		const lease = SessionWriterCustody.acquire(f.path, flockPath);
		const manager = SessionManager.openWithWriterCustody(lease, f.id);
		let prior: ReturnType<SessionManager["readOwnedHistoryPage"]>;
		try {
			manager.appendMessage({ role: "user", content: "界🌱\n".repeat(400000), timestamp: 2 });
			const raw = readFileSync(f.path);
			expect(raw.length).toBeGreaterThan(2 * 1024 * 1024);
			const first = manager.readOwnedHistoryPage(0);
			prior = first;
			const snapshot = { revision: first.revision, leafId: first.leafId };
			expect(first.sessionId).toBe(f.id);
			expect(first.totalBytes).toBe(raw.length);
			let page = first;
			const parts: Buffer[] = [];
			for (;;) {
				const bytes = Buffer.from(page.dataBase64, "base64");
				expect(bytes.length).toBeLessThanOrEqual(OWNED_TRANSCRIPT_PAGE_BYTES);
				expect(page.nextOffset - page.offset).toBe(bytes.length);
				parts.push(bytes);
				if (page.nextOffset === page.totalBytes) break;
				page = manager.readOwnedHistoryPage(page.nextOffset, snapshot);
			}
			expect(Buffer.concat(parts)).toEqual(raw);
			expect(() => manager.readOwnedHistoryPage(1)).toThrow("missing");
			expect(() => manager.readOwnedHistoryPage(-1)).toThrow("offset");
			expect(() => manager.readOwnedHistoryPage(1.5, snapshot)).toThrow("offset");
			expect(() => manager.readOwnedHistoryPage(raw.length + 1, snapshot)).toThrow("offset");
			expect(manager.readOwnedHistoryPage(raw.length, snapshot).dataBase64).toBe("");
			manager.appendMessage({ role: "user", content: "new revision", timestamp: 3 });
			expect(() => manager.readOwnedHistoryPage(first.nextOffset, snapshot)).toThrow("changed");
			expect(manager.readOwnedHistoryPage(0).revision).not.toBe(first.revision);
		} finally {
			lease.release();
		}
		expect(() => manager.readOwnedHistoryPage(0)).toThrow("not active");
		const next = SessionWriterCustody.acquire(f.path, flockPath);
		try {
			const reopened = SessionManager.openWithWriterCustody(next, f.id);
			expect(() =>
				reopened.readOwnedHistoryPage(0, { revision: prior!.revision, leafId: reopened.getLeafId() }),
			).toThrow("changed");
		} finally {
			next.release();
		}
	});
	it("refuses history reads after path replacement and unowned sessions", () => {
		const f = fixture("paged-replace");
		const lease = SessionWriterCustody.acquire(f.path, flockPath);
		try {
			const manager = SessionManager.openWithWriterCustody(lease, f.id);
			const page = manager.readOwnedHistoryPage(0);
			renameSync(f.path, `${f.path}.retained`);
			writeFileSync(f.path, f.bytes);
			expect(() => manager.readOwnedHistoryPage(page.nextOffset, page)).toThrow("identity changed");
			expect(() => SessionManager.inMemory().readOwnedHistoryPage(0)).toThrow("owned persistent");
		} finally {
			lease.release();
		}
	});
});
