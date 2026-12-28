import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { theme } from "../src/modes/interactive/theme/theme.ts";
import { createSharedPromptEffects } from "../src/modes/rpc/shared-prompt-effects.ts";
import { type SharedHostSeat, startSharedHost } from "../src/shared-host.ts";
import { testFlockPath } from "./flock-fixture.ts";
import { createTestResourceLoader } from "./utilities.ts";

// The root test runner starts vitest from the repository root, so source paths resolve from this file, never the cwd.
const sources = join(import.meta.dirname, "..", "src");

it.skipIf(process.platform !== "linux")(
	"runs resident RPC with owner-only grants and reopens journal/transcript without replay",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-host-service-"));
		const socketPath = join(directory, "host.sock");
		const journalPath = join(directory, "prompt-effects.sqlite");
		const cwd = join(directory, "cwd");
		mkdirSync(cwd);
		const provider = "host-fixture";
		const modelId = "host-model";
		const identity = { roomId: "fixture-room", terminalId: "t1", paneId: "p1", sessionId: "" };
		const manager = SessionManager.create(cwd, join(cwd, "sessions"));
		manager.appendModelChange(provider, modelId);
		manager.appendThinkingLevelChange("off");
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage("original answer"));
		identity.sessionId = manager.getSessionId();
		const path = manager.getSessionFile();
		if (!path) throw new Error("missing fixture transcript");
		const calls: string[] = [];
		let allowGrant = true;
		let seat: SharedHostSeat | undefined;
		const options = {
			directory,
			async bindAuthority(host: Awaited<ReturnType<typeof startSharedHost>>) {
				const runtime = await ModelRuntime.create({
					credentials: AuthStorage.inMemory(),
					modelsPath: null,
					refreshOnCreate: false,
				});
				runtime.registerProvider(provider, {
					api: "openai-completions",
					baseUrl: "https://offline-fixture.invalid",
					apiKey: "fixture-only",
					models: [
						{
							id: modelId,
							name: modelId,
							reasoning: false,
							input: ["text"],
							contextWindow: 64000,
							maxTokens: 1024,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					],
					streamSimple(_model, context) {
						calls.push(context.messages.at(-1)?.role ?? "missing");
						const stream = createAssistantMessageEventStream();
						stream.end(fauxAssistantMessage("synthetic service result", { responseId: "fixture" }));
						return stream;
					},
				});
				const model = runtime.getModel(provider, modelId);
				if (!model) throw new Error("missing fixture model");
				seat = await host.openPersistentSeat({
					seatId: "a",
					identity,
					expectedSessionId: identity.sessionId,
					sessionFile: path,
					flockPath: testFlockPath(),
					cwd,
					agentDir: cwd,
					model,
					thinkingLevel: "off",
					settingsManager: SettingsManager.inMemory({
						compaction: { enabled: false },
						retry: { enabled: false },
					}),
					resourceLoader: createTestResourceLoader(),
					createModelRuntime: async () => runtime,
					assertGrantAuthority() {
						if (!allowGrant) throw new Error("fixture writer revoked");
					},
					authorizeProviderInvocation: () => true, // Isolated fixture authority only.
					authorizeCommand(command) {
						return command.id === "deny" ? undefined : () => {};
					},
					getTheme: () => theme,
					reportDiagnostics: () => {},
					onShutdownRequested: () => {},
				});
			},
		};
		let host: Awaited<ReturnType<typeof startSharedHost>> | undefined;
		const sockets = new Set<ReturnType<typeof createConnection>>();
		const state = (id: string): unknown => {
			const db = new DatabaseSync(journalPath, { readOnly: true });
			try {
				return db.prepare("SELECT state FROM shared_prompt_effects_v1 WHERE request_id=?").get(id)?.state;
			} finally {
				db.close();
			}
		};
		async function connect(token: string) {
			const socket = createConnection(socketPath);
			sockets.add(socket);
			const records: unknown[] = [];
			createInterface({ input: socket }).on("line", (line) => records.push(JSON.parse(line)));
			const closed = once(socket, "close");
			await once(socket, "connect");
			socket.write(`${JSON.stringify({ type: "shared_rpc_attach", token })}\n`);
			return { socket, closed, records, send: (value: object) => socket.write(`${JSON.stringify(value)}\n`) };
		}
		try {
			chmodSync(directory, 0o755);
			await expect(startSharedHost(options)).rejects.toThrow("0700");
			chmodSync(directory, 0o700);
			await expect(
				startSharedHost({
					directory,
					bindAuthority() {
						throw new Error("authority unavailable");
					},
				}),
			).rejects.toThrow("authority unavailable");
			expect(existsSync(socketPath)).toBe(false);
			host = await startSharedHost(options);
			expect(statSync(socketPath).mode & 0o777).toBe(0o600);
			expect(statSync(journalPath).mode & 0o777).toBe(0o600);
			await expect(startSharedHost(options)).rejects.toThrow("EADDRINUSE");
			if (!seat) throw new Error("fixture seat not opened");
			allowGrant = false;
			expect(() => seat!.issueGrant()).toThrow("revoked");
			allowGrant = true;
			const { token } = seat.issueGrant();
			const peer = await connect(token);
			await vi.waitFor(() =>
				expect(peer.records).toContainEqual({ type: "shared_rpc_socket_bound", sessionId: identity.sessionId }),
			);
			const replay = await connect(token);
			await replay.closed;
			expect(replay.records).toEqual([]);
			peer.send({ type: "prompt", id: "deny", message: "denied" });
			await vi.waitFor(() =>
				expect(peer.records).toContainEqual(expect.objectContaining({ id: "deny", success: false })),
			);
			expect(state("deny")).toBeUndefined();
			peer.send({ type: "prompt", id: "first", message: "fresh fixture" });
			await vi.waitFor(() => expect(state("first")).toBe("settled_unverified"));
			const staleObservation = seat.observeConnection();
			peer.socket.end();
			await peer.closed;
			const replacement = await connect(seat.issueGrant().token);
			await vi.waitFor(() =>
				expect(replacement.records).toContainEqual(
					expect.objectContaining({ type: "shared_rpc_reconnected", requiresResync: true }),
				),
			);
			replacement.send({ type: "prompt", id: "before-sync", message: "wait" });
			await vi.waitFor(() =>
				expect(replacement.records).toContainEqual(expect.objectContaining({ id: "before-sync", success: false })),
			);
			expect(() => staleObservation.confirmResync()).toThrow("connection changed");
			seat.observeConnection().confirmResync();
			replacement.send({ type: "get_state", id: "synced" });
			await vi.waitFor(() =>
				expect(replacement.records).toContainEqual(expect.objectContaining({ id: "synced", success: true })),
			);
			await host.close();
			expect(existsSync(socketPath)).toBe(false);
			expect(calls).toEqual(["user"]);

			host = await startSharedHost(options);
			const next = await connect(seat.issueGrant().token);
			await vi.waitFor(() =>
				expect(next.records).toContainEqual({ type: "shared_rpc_socket_bound", sessionId: identity.sessionId }),
			);
			next.send({ type: "prompt", id: "first", message: "must not replay" });
			await vi.waitFor(() =>
				expect(next.records).toContainEqual(expect.objectContaining({ id: "first", success: false })),
			);
			await host.close();
			const db = new DatabaseSync(journalPath);
			createSharedPromptEffects(db).begin(
				identity,
				{ type: "prompt", id: "lost", message: "lost receipt" },
				provider,
				modelId,
				null,
			);
			db.close();
			host = await startSharedHost(options);
			const pending = await connect(seat.issueGrant().token);
			await vi.waitFor(() =>
				expect(pending.records).toContainEqual({ type: "shared_rpc_socket_bound", sessionId: identity.sessionId }),
			);
			pending.send({ type: "prompt", id: "different", message: "must reconcile" });
			await vi.waitFor(() =>
				expect(pending.records).toContainEqual(expect.objectContaining({ id: "different", success: false })),
			);
			expect(state("lost")).toBe("attempted");
			expect(state("different")).toBeUndefined();
			expect(calls).toEqual(["user"]);
			expect(
				SessionManager.open(path)
					.getBranch()
					.filter((e) => e.type === "message" && e.message.role === "user"),
			).toHaveLength(2);
		} finally {
			for (const socket of sockets) socket.destroy();
			if (host) await vi.waitFor(() => host!.close());
			rmSync(directory, { recursive: true, force: true });
		}
	},
	15000,
);

it.skipIf(process.platform !== "linux")(
	"the executable starts only through a trusted preload and drains on TERM",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-host-cli-"));
		const socketPath = join(directory, "host.sock");
		const entry = join(sources, "shared-host-daemon.ts");
		const preload = join(directory, "owner.mjs");
		writeFileSync(
			preload,
			[
				`import { configureSharedHost } from ${JSON.stringify(pathToFileURL(join(sources, "shared-host.ts")).href)};`,
				`configureSharedHost({ directory: ${JSON.stringify(directory)}, bindAuthority() {} });`,
			].join("\n"),
			{ mode: 0o600 },
		);
		const child = spawn(
			process.execPath,
			["--import", join(sources, "experimental/source-resolver.ts"), "--import", preload, entry],
			{
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		const closed = once(child, "close");
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		try {
			await vi.waitFor(
				() => {
					expect(child.exitCode, stderr).toBeNull();
					expect(statSync(socketPath).mode & 0o777).toBe(0o600);
				},
				{ timeout: 60_000 },
			);
			// The SQLite schema is created before the host installs its process handlers.
			const socket = createConnection(socketPath);
			try {
				await once(socket, "connect");
				socket.end("{}\n");
				await once(socket, "close");
			} finally {
				socket.destroy();
			}
			child.kill("SIGTERM");
			expect(await closed).toEqual([0, null]);
			expect(existsSync(socketPath)).toBe(false);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await closed;
			rmSync(directory, { recursive: true, force: true });
		}
	},
	120_000,
);

it("the executable refuses to run without the trusted owner preload", () => {
	const launch = spawnSync(
		process.execPath,
		["--import", join(sources, "experimental/source-resolver.ts"), join(sources, "shared-host-daemon.ts")],
		{
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	expect(launch.status).toBe(1);
	expect(launch.stderr).toContain("Shared host startup refused");
});
