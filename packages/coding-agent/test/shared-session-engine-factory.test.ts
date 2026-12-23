import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { SessionWriterCustody } from "../src/core/session-writer-custody.ts";
import { createSharedSessionEngineFactory } from "../src/core/shared-session-engine-factory.ts";
import { theme } from "../src/modes/interactive/theme/theme.ts";
import { serializeJsonLine } from "../src/modes/rpc/jsonl.ts";
import { createSharedPromptEffects } from "../src/modes/rpc/shared-prompt-effects.ts";
import { bindSharedRpcPresentation, type SharedRpcPeer } from "../src/modes/rpc/shared-rpc-presentation.ts";
import { createSharedRpcSocketAdmission } from "../src/modes/rpc/shared-rpc-socket.ts";
import { testFlockPath } from "./flock-fixture.ts";

import { createEngineFixture } from "./shared-engine-fixture.ts";

const { root, calls, optionsFor, makeRuntime, model, answer } = createEngineFixture();
function checkReopenedSession(
	accepted: { session: { sessionId: string }; close(): void },
	manager: SessionManager,
	sessionFile: string,
	bytes: Buffer,
) {
	try {
		expect(accepted.session.sessionId).toBe(manager.getSessionId());
	} finally {
		accepted.close();
	}
	expect(readFileSync(sessionFile)).toEqual(bytes);
}

type BindOptions = Parameters<typeof bindSharedRpcPresentation>[1];
async function bindPeer(
	cwd: string,
	engine: Parameters<typeof bindSharedRpcPresentation>[0],
	identity: BindOptions["identity"],
	io: SharedRpcPeer,
	authorize: BindOptions["authorizeCommand"],
) {
	const effectsDb = new DatabaseSync(join(cwd, "effects.sqlite"));
	const binding = await bindSharedRpcPresentation(engine, {
		promptEffects: createSharedPromptEffects(effectsDb),
		identity,
		peer: io,
		getTheme: () => theme,
		reportDiagnostics: () => {},
		authorizeCommand: authorize,
		onShutdownRequested: () => {},
	});
	return { effectsDb, binding };
}

describe("shared SDK engine construction", () => {
	it("opens eight real SDK sessions without cross-seat provider configuration", async () => {
		const factory = createSharedSessionEngineFactory();
		const opts = await Promise.all(Array.from({ length: 8 }, (_, i) => optionsFor(`seat-${i}`)));
		const engines = await Promise.all(opts.map((o) => factory.open(o)));
		try {
			calls.length = 0;
			expect(new Set(engines.map((x) => x.session.sessionId)).size).toBe(8);
			await Promise.all(engines.map((x) => x.session.bindExtensions({})));
			await Promise.all(engines.map((x) => x.session.prompt("local-only fixture")));
			expect(calls.slice().sort()).toEqual(opts.map((x) => x.seatId));
			for (const x of engines) expect(x.session.getLastAssistantText()).toBe(x.seatId);
		} finally {
			for (const x of engines.reverse()) x.close();
		}
	});
	it("reserves a seat before asynchronous runtime creation", async () => {
		const factory = createSharedSessionEngineFactory();
		const a = await optionsFor("reserved");
		const b = await optionsFor("other");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = factory.open({
			...a,
			createModelRuntime: async () => {
				await gate;
				return makeRuntime();
			},
		});
		try {
			await expect(factory.open({ ...b, seatId: a.seatId })).rejects.toThrow("already owned");
			await expect(factory.open({ ...a, seatId: "different-seat" })).rejects.toThrow("already owned");
		} finally {
			release();
			(await pending).close();
		}
	});
	it("rejects mutable registry reuse and releases only the failed seat reservation", async () => {
		const factory = createSharedSessionEngineFactory();
		const runtime = await makeRuntime();
		const a = await optionsFor("registry-a");
		const b = await optionsFor("registry-b");
		const first = await factory.open({ ...a, createModelRuntime: async () => runtime });
		try {
			await expect(factory.open({ ...b, createModelRuntime: async () => runtime })).rejects.toThrow(
				"model runtime reuse",
			);
			const next = await optionsFor("registry-b");
			const second = await factory.open(next);
			try {
				expect(second.session.sessionId).not.toBe(first.session.sessionId);
			} finally {
				second.close();
			}
		} finally {
			first.close();
		}
	});
	it("rejects reuse of session state even after the former engine is closed", async () => {
		const factory = createSharedSessionEngineFactory();
		const a = await optionsFor("state-reuse");
		const first = await factory.open(a);
		first.close();
		first.close();
		await expect(factory.open(a)).rejects.toThrow("session state reuse");
	});
	it("rejects mismatched working directory before runtime creation", async () => {
		const factory = createSharedSessionEngineFactory();
		const a = await optionsFor("bad-cwd");
		let created = false;
		await expect(
			factory.open({
				...a,
				cwd: root,
				createModelRuntime: async () => {
					created = true;
					return makeRuntime();
				},
			}),
		).rejects.toThrow("cwd mismatch");
		expect(created).toBe(false);
	});
});

describe("shared native presentation custody and persistent session continuity", () => {
	it("reattaches the same resident engine, fences duplicate/mismatched attachments and stale detach", async () => {
		const factory = createSharedSessionEngineFactory();
		const options = await optionsFor("attachment-seat");
		const native = {
			roomId: "attachment-room",
			terminalId: "terminal-fixture",
			paneId: "pane-fixture",
			sessionId: options.sessionManager.getSessionId(),
		};
		const engine = await factory.open({ ...options, presentationIdentity: native });
		try {
			expect(() => engine.attach({ ...native, paneId: "wrong-pane" })).toThrow("identity mismatch");
			const first = engine.attach(native);
			expect(first.session).toBe(engine.session);
			expect(() => engine.attach(native)).toThrow("already attached");
			expect(() => engine.close()).toThrow("still attached");
			first.detach();
			const second = engine.attach(native);
			first.detach();
			expect(() => engine.close()).toThrow("still attached");
			expect(second.session).toBe(first.session);
			second.detach();
			const pending = vi.spyOn(engine.session, "pendingMessageCount", "get").mockReturnValue(1);
			try {
				expect(() => engine.close()).toThrow("pending messages");
			} finally {
				pending.mockRestore();
			}
		} finally {
			engine.close();
		}
		expect(() => engine.attach(native)).toThrow("closed");
	});
	it.skipIf(process.platform !== "linux")(
		"reopens a real persistent branch with exact transcript bytes and rejects a second writer",
		async () => {
			const factory = createSharedSessionEngineFactory();
			const options = await optionsFor("persistent-seat");
			const manager = SessionManager.create(options.cwd, join(options.cwd, "sessions"));
			manager.appendModelChange(model.provider, model.id);
			manager.appendThinkingLevelChange("off");
			manager.appendMessage({ role: "user", content: "original fixture", timestamp: 1 });
			const forkPoint = manager.appendMessage(answer("original assistant"));
			manager.appendMessage({ role: "user", content: "abandoned fixture branch", timestamp: 2 });
			manager.appendMessage(answer("abandoned assistant"));
			manager.branch(forkPoint);
			manager.appendMessage({ role: "user", content: "selected fixture branch", timestamp: 3 });
			manager.appendMessage(answer("selected assistant"));
			manager.appendCustomEntry("fixture-proof", { branch: "selected" });
			const path = manager.getSessionFile();
			expect(path).toBeTruthy();
			if (!path) throw new Error("persistent fixture failed to create file");
			const bytes = readFileSync(path);
			const selected = manager.getBranch().map((x) => x.id);
			const sessionId = manager.getSessionId();
			const native = {
				roomId: "persistent-room",
				terminalId: "terminal-persistent",
				paneId: "pane-persistent",
				sessionId,
			};
			const flockPath = testFlockPath();
			expect(flockPath).toBeTruthy();
			await expect(factory.open({ ...options, sessionManager: SessionManager.open(path) })).rejects.toThrow(
				"requires writer custody",
			);
			const first = await factory.openPersistent({
				...options,
				sessionFile: path,
				expectedSessionId: sessionId,
				flockPath,
				presentationIdentity: native,
			});
			try {
				const attach = first.attach(native);
				expect(first.session.sessionId).toBe(sessionId);
				expect(first.session.sessionFile).toBe(path);
				const other = await optionsFor("duplicate-persistent-seat");
				await expect(
					factory.openPersistent({
						...other,
						cwd: options.cwd,
						sessionFile: path,
						expectedSessionId: sessionId,
						flockPath,
					}),
				).rejects.toThrow("already owned");
				const anotherFactory = createSharedSessionEngineFactory();
				await expect(
					anotherFactory.openPersistent({
						...other,
						cwd: options.cwd,
						sessionFile: path,
						expectedSessionId: sessionId,
						flockPath,
					}),
				).rejects.toThrow("already owned");
				// A distinct OS process cannot acquire the held inode lock.
				expect(
					spawnSync(flockPath, ["--nonblock", "--conflict-exit-code", "73", path, "/bin/sh", "-c", "exit 0"])
						.status,
				).toBe(73);
				expect(
					first.session.messages.some((m) => m.role === "user" && m.content === "abandoned fixture branch"),
				).toBe(false);
				expect(
					first.session.messages.some((m) => m.role === "user" && m.content === "selected fixture branch"),
				).toBe(true);
				attach.detach();
			} finally {
				first.close();
			}
			expect(readFileSync(path)).toEqual(bytes);
			const reopenedOptions = await optionsFor("persistent-seat");
			const reopenedManager = SessionManager.open(path);
			expect(reopenedManager.getBranch().map((x) => x.id)).toEqual(selected);
			const second = await factory.openPersistent({
				...reopenedOptions,
				sessionFile: path,
				expectedSessionId: sessionId,
				flockPath,
				presentationIdentity: native,
			});
			try {
				const attach = second.attach(native);
				expect(second.session.sessionId).toBe(sessionId);
				expect(second.session.model?.id).toBe(model.id);
				expect(second.session.thinkingLevel).toBe("off");
				expect(second.session.getLastAssistantText()).toBe("selected assistant");
				attach.detach();
			} finally {
				second.close();
			}
			expect(readFileSync(path)).toEqual(bytes);
			console.log(
				"PERSISTENT_BRANCH_PROOF",
				JSON.stringify({
					branchEntries: selected.length,
					byteCount: bytes.length,
					bytesPreserved: true,
					duplicateWriterRejected: true,
				}),
			);
		},
	);
});

describe("shared persistent admission before transcript loading", () => {
	it.skipIf(process.platform !== "linux")(
		"rejects duplicate persistent admission before opening or decoding a transcript",
		async () => {
			const factory = createSharedSessionEngineFactory();
			const first = await optionsFor("preflight-inflight");
			const other = await optionsFor("preflight-distinct");
			const manager = SessionManager.create(other.cwd, join(other.cwd, "sessions"));
			manager.appendModelChange(model.provider, model.id);
			manager.appendThinkingLevelChange("off");
			manager.appendMessage({ role: "user", content: "unchanged fixture", timestamp: 1 });
			const sessionFile = manager.getSessionFile()!;
			const bytes = readFileSync(sessionFile);
			const flockPath = testFlockPath();
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const pending = factory.open({
				...first,
				createModelRuntime: async () => {
					await gate;
					return makeRuntime();
				},
			});
			const acquire = vi.spyOn(SessionWriterCustody, "acquire");
			try {
				await expect(
					factory.openPersistent({
						...other,
						seatId: first.seatId,
						sessionFile,
						expectedSessionId: manager.getSessionId(),
						flockPath,
					}),
				).rejects.toThrow("already owned");
				expect(acquire).not.toHaveBeenCalled();
				await expect(
					factory.openPersistent({
						...other,
						sessionFile,
						expectedSessionId: first.sessionManager.getSessionId(),
						flockPath,
					}),
				).rejects.toThrow("already owned");
				expect(acquire).not.toHaveBeenCalled();
				expect(readFileSync(sessionFile)).toEqual(bytes);
			} finally {
				acquire.mockRestore();
				release();
				(await pending).close();
			}
			const accepted = await factory.openPersistent({
				...other,
				seatId: first.seatId,
				sessionFile,
				expectedSessionId: manager.getSessionId(),
				flockPath,
			});
			checkReopenedSession(accepted, manager, sessionFile, bytes);
		},
	);
});

describe("shared persistent admission rejects invalid metadata before transcript I/O", () => {
	it.skipIf(process.platform !== "linux")(
		"rejects an invalid presentation before acquiring a transcript",
		async () => {
			const factory = createSharedSessionEngineFactory();
			const options = await optionsFor("invalid-native-admission");
			const manager = SessionManager.create(options.cwd, join(options.cwd, "sessions"));
			manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
			const sessionFile = manager.getSessionFile()!;
			const bytes = readFileSync(sessionFile);
			const acquire = vi.spyOn(SessionWriterCustody, "acquire");
			try {
				await expect(
					factory.openPersistent({
						...options,
						sessionFile,
						expectedSessionId: manager.getSessionId(),
						flockPath: testFlockPath(),
						presentationIdentity: {
							roomId: "invalid-room",
							terminalId: "terminal",
							paneId: "pane",
							sessionId: "wrong-session",
						},
					}),
				).rejects.toThrow("Invalid shared presentation identity");
				expect(acquire).not.toHaveBeenCalled();
				expect(readFileSync(sessionFile)).toEqual(bytes);
			} finally {
				acquire.mockRestore();
			}
		},
	);
	it.skipIf(process.platform !== "linux")(
		"rejects already-used mutable state before acquiring a transcript",
		async () => {
			const factory = createSharedSessionEngineFactory();
			const used = await optionsFor("used-mutable-admission");
			const engine = await factory.open(used);
			engine.close();
			const fresh = await optionsFor("fresh-mutable-admission");
			const manager = SessionManager.create(fresh.cwd, join(fresh.cwd, "sessions"));
			manager.appendModelChange(model.provider, model.id);
			manager.appendThinkingLevelChange("off");
			manager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
			const sessionFile = manager.getSessionFile()!;
			const bytes = readFileSync(sessionFile);
			const persistent = {
				...fresh,
				sessionFile,
				expectedSessionId: manager.getSessionId(),
				flockPath: testFlockPath(),
			};
			const acquire = vi.spyOn(SessionWriterCustody, "acquire");
			try {
				await expect(
					factory.openPersistent({ ...persistent, settingsManager: used.settingsManager }),
				).rejects.toThrow("Shared session state reuse");
				await expect(
					factory.openPersistent({ ...persistent, resourceLoader: used.resourceLoader }),
				).rejects.toThrow("Shared session state reuse");
				expect(acquire).not.toHaveBeenCalled();
			} finally {
				acquire.mockRestore();
			}
			const accepted = await factory.openPersistent(persistent);
			checkReopenedSession(accepted, manager, sessionFile, bytes);
		},
	);
});

describe("room-qualified native presentation identity", () => {
	it("rejects a different room on attachment even when terminal, pane and session match", async () => {
		const factory = createSharedSessionEngineFactory();
		const options = await optionsFor("room-attach");
		const native = {
			roomId: "room-a",
			terminalId: "same-terminal",
			paneId: "same-pane",
			sessionId: options.sessionManager.getSessionId(),
		};
		const engine = await factory.open({ ...options, presentationIdentity: native });
		let mistaken: ReturnType<typeof engine.attach> | undefined;
		try {
			expect(() => {
				mistaken = engine.attach({ ...native, roomId: "room-b" });
			}).toThrow("identity mismatch");
			engine.attach(native).detach();
		} finally {
			mistaken?.detach();
			engine.close();
		}
	});
	it("reserves room-local terminal and pane IDs during open, permits other rooms and releases on close or failure", async () => {
		const factory = createSharedSessionEngineFactory();
		const a = await optionsFor("room-reserve-a");
		const b = await optionsFor("room-reserve-b");
		const c = await optionsFor("room-reserve-c");
		const identity = {
			roomId: "room-a",
			terminalId: "terminal",
			paneId: "pane",
			sessionId: a.sessionManager.getSessionId(),
		};
		const bIdentity = { ...identity, sessionId: b.sessionManager.getSessionId() };
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = factory.open({
			...a,
			presentationIdentity: identity,
			createModelRuntime: async () => {
				await gate;
				return makeRuntime();
			},
		});
		try {
			const runtime = vi.fn(makeRuntime);
			await expect(
				factory
					.open({
						...b,
						presentationIdentity: { ...bIdentity, paneId: "other-pane" },
						createModelRuntime: runtime,
					})
					.then((unexpected) => {
						unexpected.close();
						return undefined;
					}),
			).rejects.toThrow("presentation is already owned");
			await expect(
				factory
					.open({
						...b,
						presentationIdentity: { ...bIdentity, terminalId: "other-terminal" },
						createModelRuntime: runtime,
					})
					.then((unexpected) => {
						unexpected.close();
						return undefined;
					}),
			).rejects.toThrow("presentation is already owned");
			expect(runtime).not.toHaveBeenCalled();
			const other = await factory.open({
				...c,
				presentationIdentity: { ...identity, roomId: "room-b", sessionId: c.sessionManager.getSessionId() },
			});
			other.close();
		} finally {
			release();
			(await pending).close();
		}
		await expect(
			factory.open({
				...b,
				presentationIdentity: bIdentity,
				createModelRuntime: async () => {
					throw new Error("fixture runtime failure");
				},
			}),
		).rejects.toThrow("fixture runtime failure");
		const next = await optionsFor("room-reserve-next");
		const accepted = await factory.open({
			...next,
			presentationIdentity: { ...identity, sessionId: next.sessionManager.getSessionId() },
		});
		accepted.close();
	});
	it.skipIf(process.platform !== "linux")(
		"rejects duplicate native identity before persistent transcript acquisition",
		async () => {
			const factory = createSharedSessionEngineFactory();
			const a = await optionsFor("native-preflight-a");
			const b = await optionsFor("native-preflight-b");
			const manager = SessionManager.create(b.cwd, join(b.cwd, "sessions"));
			manager.appendModelChange(model.provider, model.id);
			manager.appendThinkingLevelChange("off");
			manager.appendMessage({ role: "user", content: "unchanged", timestamp: 1 });
			const sessionFile = manager.getSessionFile()!;
			const bytes = readFileSync(sessionFile);
			const native = {
				roomId: "room-a",
				terminalId: "terminal",
				paneId: "pane",
				sessionId: a.sessionManager.getSessionId(),
			};
			const first = await factory.open({ ...a, presentationIdentity: native });
			const persistent = {
				...b,
				sessionFile,
				expectedSessionId: manager.getSessionId(),
				flockPath: testFlockPath(),
				presentationIdentity: { ...native, sessionId: manager.getSessionId() },
			};
			const acquire = vi.spyOn(SessionWriterCustody, "acquire");
			try {
				await expect(
					factory.openPersistent(persistent).then((unexpected) => {
						unexpected.close();
						return undefined;
					}),
				).rejects.toThrow("presentation is already owned");
				expect(acquire).not.toHaveBeenCalled();
			} finally {
				acquire.mockRestore();
				first.close();
			}
			const accepted = await factory.openPersistent(persistent);
			accepted.close();
			expect(readFileSync(sessionFile)).toEqual(bytes);
		},
	);
});

describe("resident shared RPC presentation", () => {
	function peer() {
		const lines: string[] = [];
		let receive: ((line: string) => void) | undefined;
		let disconnect: (() => void) | undefined;
		let detachCount = 0;
		const io: SharedRpcPeer = {
			writeLine: (line) => lines.push(line),
			waitForOutput: async () => {},
			attachInput(onLine, onDisconnect) {
				receive = onLine;
				disconnect = onDisconnect;
				return () => {
					detachCount++;
				};
			},
		};
		return {
			io,
			get detachCount() {
				return detachCount;
			},
			send(command: object) {
				receive!(JSON.stringify(command));
			},
			disconnect() {
				disconnect!();
			},
			records() {
				return lines.map((line) => JSON.parse(line));
			},
		};
	}

	it("reconnects a resident engine without a new startup or stale connection effects", async () => {
		const factory = createSharedSessionEngineFactory();
		const opts = await optionsFor("rpc-resident");
		const identity = { roomId: "r1", paneId: "p1", terminalId: "t1", sessionId: opts.sessionManager.getSessionId() };
		const engine = await factory.open({ ...opts, presentationIdentity: identity });
		const first = peer();
		const startup = vi.spyOn(engine.session.extensionRunner, "emit");
		const authorize = vi.fn(async () => undefined);
		const { effectsDb, binding } = await bindPeer(opts.cwd, engine, identity, first.io, authorize);
		const startupCount = () => startup.mock.calls.filter(([event]) => event.type === "session_start").length;
		try {
			expect(startupCount()).toBe(1);
			expect(() => engine.attach(identity)).toThrow();
			first.send({ type: "prompt", id: "one", message: "first turn" });
			await vi.waitFor(() => expect(engine.session.getLastAssistantText()).toBe("rpc-resident"));
			await engine.session.waitForIdle();
			await vi.waitFor(() =>
				expect(first.records()).toContainEqual(expect.objectContaining({ id: "one", success: true })),
			);
			first.disconnect();
			expect(first.detachCount).toBe(1);
			const second = peer();
			expect(() => binding.reconnect({ ...identity, roomId: "other" }, second.io)).toThrow("identity mismatch");
			await vi.waitFor(() => binding.reconnect(identity, second.io));
			expect(second.records()).toContainEqual(
				expect.objectContaining({
					type: "shared_rpc_reconnected",
					requiresResync: true,
					sessionId: identity.sessionId,
				}),
			);
			first.send({ type: "prompt", id: "stale", message: "stale connection" });
			second.send({ type: "prompt", id: "before-resync", message: "must wait for resync" });
			await vi.waitFor(() =>
				expect(second.records()).toContainEqual(
					expect.objectContaining({
						id: "before-resync",
						success: false,
						error: "Shared RPC reconnect requires host resync confirmation",
					}),
				),
			);
			expect(() => binding.confirmResync(first.io)).toThrow("does not match");
			await vi.waitFor(() => binding.confirmResync(second.io));

			second.send({ type: "get_state", id: "state" });
			second.send({ type: "set_model", id: "switch", provider: "other", modelId: "other" });
			await vi.waitFor(() => {
				expect(second.records()).toContainEqual(
					expect.objectContaining({
						id: "state",
						success: true,
						data: expect.objectContaining({ sessionId: identity.sessionId }),
					}),
				);
				expect(second.records()).toContainEqual(expect.objectContaining({ id: "switch", success: false }));
			});
			expect(authorize.mock.calls).toHaveLength(2);
			expect(startupCount()).toBe(1);
			expect(engine.session.model?.provider).toBe(model.provider);
			expect(engine.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
			second.send({ type: "prompt", id: "after-resync", message: "second turn after verified resync" });
			await vi.waitFor(() =>
				expect(engine.session.messages.filter((message) => message.role === "user")).toHaveLength(2),
			);
			await engine.session.waitForIdle();
			await vi.waitFor(() =>
				expect(second.records()).toContainEqual(expect.objectContaining({ id: "after-resync", success: true })),
			);

			await vi.waitFor(() => binding.close());
			expect(second.detachCount).toBe(1);
		} finally {
			await engine.session.waitForIdle();
			await binding.close();
			engine.close();
			effectsDb.close();
		}
	});

	it("holds an unsettled presentation after disconnect and refuses stale admission", async () => {
		const factory = createSharedSessionEngineFactory();
		const opts = await optionsFor("rpc-race");
		const identity = { roomId: "r2", paneId: "p1", terminalId: "t1", sessionId: opts.sessionManager.getSessionId() };
		const engine = await factory.open({ ...opts, presentationIdentity: identity });
		const first = peer();
		let allow!: () => void;
		const gate = new Promise<void>((resolve) => {
			allow = resolve;
		});
		const authorize = vi.fn(() => gate.then(() => undefined));
		const { effectsDb, binding } = await bindPeer(opts.cwd, engine, identity, first.io, authorize);
		try {
			first.send({ type: "prompt", id: "pending", message: "must not execute" });
			await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(1));
			first.disconnect();
			await expect(binding.close()).rejects.toThrow("not quiescent");
			const second = peer();
			expect(() => binding.reconnect(identity, second.io)).toThrow("unsettled");
			allow();
			await vi.waitFor(() => binding.reconnect(identity, second.io));
			expect(engine.session.messages.filter((message) => message.role === "user")).toHaveLength(0);
			await binding.close();
		} finally {
			allow();
			await vi.waitFor(() => binding.close());
			engine.close();
			effectsDb.close();
		}
	});
});

describe("existing shared host socket admission", () => {
	it("binds one-use grants to the exact resident engine on a real private Unix socket", async () => {
		const factory = createSharedSessionEngineFactory();
		const a = await optionsFor("socket-seat-a");
		const b = await optionsFor("socket-seat-b");
		const persisted = SessionManager.create(a.cwd, join(a.cwd, "socket-history"));
		persisted.appendModelChange(model.provider, model.id);
		persisted.appendThinkingLevelChange("off");
		persisted.appendMessage(answer("界🌱\n".repeat(80000)));
		const pathA = persisted.getSessionFile()!;
		const ia = { roomId: "room-a", paneId: "p1", terminalId: "t1", sessionId: persisted.getSessionId() };
		const ib = { roomId: "room-b", paneId: "p1", terminalId: "t1", sessionId: b.sessionManager.getSessionId() };
		const ea = await factory.openPersistent({
			...a,
			sessionFile: pathA,
			expectedSessionId: ia.sessionId,
			flockPath: testFlockPath(),
			presentationIdentity: ia,
		});
		const eb = await factory.open({ ...b, presentationIdentity: ib });
		const effectsDb = new DatabaseSync(join(a.cwd, "socket-effects.sqlite"));
		const router = createSharedRpcSocketAdmission();
		const options = {
			assertGrantAuthority: () => {},
			promptEffects: createSharedPromptEffects(effectsDb),
			getTheme: () => theme,
			reportDiagnostics: () => {},
			authorizeCommand: async () => undefined,
			onShutdownRequested: () => {},
		};
		const ra = router.register(ea, { ...options, identity: ia });
		const rb = router.register(eb, { ...options, identity: ib });
		const dir = mkdtempSync("/tmp/pi-shared-rpc-");
		const path = join(dir, "s");
		chmodSync(dir, 0o700);
		const connections: Socket[] = [];
		const accepted: Array<Awaited<ReturnType<typeof router.accept>>> = [];
		const rejected: string[] = [];
		const server = createServer((socket) => {
			connections.push(socket);
			void router.accept(socket).then(
				(result) => accepted.push(result),
				(error: Error) => rejected.push(error.message),
			);
		});
		await new Promise<void>((resolve) => server.listen(path, resolve));
		chmodSync(path, 0o600);
		const clients: Socket[] = [];
		async function client(token: string, extra = "") {
			const socket = createConnection(path);
			clients.push(socket);
			let buffered = "";
			const records: Array<Record<string, unknown>> = [];
			socket.setEncoding("utf8");
			socket.on("data", (chunk: string) => {
				buffered += chunk;
				let newline = buffered.indexOf("\n");
				while (newline >= 0) {
					records.push(JSON.parse(buffered.slice(0, newline)));
					buffered = buffered.slice(newline + 1);
					newline = buffered.indexOf("\n");
				}
			});
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			socket.write(serializeJsonLine({ type: "shared_rpc_attach", token }) + extra);
			return {
				socket,
				records,
				send(command: object) {
					socket.write(serializeJsonLine(command));
				},
			};
		}
		try {
			const ga = ra.issueGrant();
			const gb = rb.issueGrant();
			expect(() => ra.issueGrant()).toThrow("outstanding");
			const ca = await client(ga.token);
			const cb = await client(gb.token);
			await vi.waitFor(() => expect(accepted).toHaveLength(2));
			const fragmented = Buffer.from(serializeJsonLine({ type: "get_state", id: "a-state-界" }));
			const boundary = fragmented.indexOf(Buffer.from("界")) + 1;
			ca.socket.write(fragmented.subarray(0, boundary));
			await new Promise((resolve) => setTimeout(resolve, 10));
			ca.socket.write(fragmented.subarray(boundary));
			ca.send({ type: "get_state", id: "a-state" });
			cb.send({ type: "get_state", id: "b-state" });
			await vi.waitFor(() => {
				expect(ca.records).toContainEqual(
					expect.objectContaining({ id: "a-state", data: expect.objectContaining({ sessionId: ia.sessionId }) }),
				);
				expect(cb.records).toContainEqual(
					expect.objectContaining({ id: "b-state", data: expect.objectContaining({ sessionId: ib.sessionId }) }),
				);
			});
			await vi.waitFor(() =>
				expect(ca.records).toContainEqual(expect.objectContaining({ id: "a-state-界", success: true })),
			);
			expect(ca.records.some((record) => record.id === "b-state")).toBe(false);
			// A native presentation receives only bounded byte pages, never an entire history response.
			ca.send({ type: "get_messages", id: "unbounded" });
			cb.send({ type: "get_history_page", id: "unowned", offset: 0 });
			await vi.waitFor(() => {
				expect(ca.records).toContainEqual(expect.objectContaining({ id: "unbounded", success: false }));
				expect(cb.records).toContainEqual(expect.objectContaining({ id: "unowned", success: false }));
			});
			const expectedHistory = readFileSync(pathA);
			const received: Buffer[] = [];
			let offset = 0;
			let snapshot: { revision: string; leafId: string | null } | undefined;
			do {
				const id = `page-${offset}`;
				ca.send({ type: "get_history_page", id, offset, snapshot });
				await vi.waitFor(() => expect(ca.records.some((record) => record.id === id)).toBe(true));
				const response = ca.records.find((record) => record.id === id);
				expect(response).toMatchObject({
					success: true,
					data: { sessionId: ia.sessionId, totalBytes: expectedHistory.length, offset },
				});
				const page = response!.data as {
					revision: string;
					leafId: string | null;
					dataBase64: string;
					nextOffset: number;
					totalBytes: number;
				};
				snapshot = { revision: page.revision, leafId: page.leafId };
				const bytes = Buffer.from(page.dataBase64, "base64");
				expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
				expect(page.nextOffset).toBeGreaterThan(offset);
				received.push(bytes);
				offset = page.nextOffset;
			} while (offset < expectedHistory.length);
			expect(Buffer.concat(received)).toEqual(expectedHistory);
			expect(cb.records.some((record) => String(record.id).startsWith("page-"))).toBe(false);
			const replay = await client(ga.token);
			await vi.waitFor(() => expect(rejected).toContain("Shared socket grant refused"));
			expect(replay.records).toHaveLength(0);
			ca.send({ type: "prompt", id: "a-work", message: "seat a" });
			cb.send({ type: "prompt", id: "b-work", message: "seat b" });
			await vi.waitFor(() => {
				expect(ea.session.getLastAssistantText()).toBe("socket-seat-a");
				expect(eb.session.getLastAssistantText()).toBe("socket-seat-b");
			});
			await Promise.all([ea.session.waitForIdle(), eb.session.waitForIdle()]);
			ca.socket.end();
			await new Promise<void>((resolve) => ca.socket.once("close", resolve));
			const next = await client(ra.issueGrant().token);
			await vi.waitFor(() => expect(accepted).toHaveLength(3));
			next.send({ type: "prompt", id: "unconfirmed", message: "blocked" });
			await vi.waitFor(() =>
				expect(next.records).toContainEqual(expect.objectContaining({ id: "unconfirmed", success: false })),
			);
			await vi.waitFor(() => accepted[2].confirmResync());
			next.send({ type: "prompt", id: "a-work", message: "must not replay earlier request" });
			await vi.waitFor(() =>
				expect(next.records).toContainEqual(
					expect.objectContaining({
						id: "a-work",
						success: false,
						error: expect.stringContaining("already recorded"),
					}),
				),
			);
			expect(ea.session.messages.filter((m) => m.role === "user")).toHaveLength(1);

			next.send({ type: "prompt", id: "confirmed", message: "new work" });
			await vi.waitFor(() => expect(ea.session.messages.filter((m) => m.role === "user")).toHaveLength(2));
			await ea.session.waitForIdle();
			expect(eb.session.messages.filter((m) => m.role === "user")).toHaveLength(1);
			const pipelined = await client(rb.issueGrant().token, serializeJsonLine({ type: "get_state", id: "early" }));
			await vi.waitFor(() => expect(rejected).toContain("Shared socket commands before admission refused"));
			expect(pipelined.records).toHaveLength(0);
		} finally {
			await Promise.all([ea.session.waitForIdle(), eb.session.waitForIdle()]);
			await vi.waitFor(async () => {
				await ra.close();
				await rb.close();
			});
			ea.close();
			eb.close();
			effectsDb.close();
			for (const socket of [...clients, ...connections]) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(dir, { recursive: true });
		}
	}, 120_000);
});
