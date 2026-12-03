// Private cross-process P08 fixture. No provider requests or production transports.
import { spawnSync } from "node:child_process";
import fs, { fdatasyncSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Model } from "@earendil-works/pi-ai";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createSharedSessionEngineFactory, type SharedSeatEngine } from "../src/core/shared-session-engine-factory.ts";
import { theme } from "../src/modes/interactive/theme/theme.ts";
import { createSharedPromptEffects } from "../src/modes/rpc/shared-prompt-effects.ts";
import { createSharedRpcSocketAdmission, type SharedRpcSocketSeat } from "../src/modes/rpc/shared-rpc-socket.ts";
import { createSharedWriterTransfer } from "../src/modes/rpc/shared-writer-transfer.ts";

const [cwd, owner] = process.argv.slice(2);
const trace = join(cwd, "flush-proof");
const sessionFile = join(cwd, "seat.jsonl");
const socketPath = join(cwd, `${owner}-${process.pid}.sock`);
const flockPath = process.env.PI_TEST_FLOCK!;
const truePath = process.env.P08_TRUE!;
const db = new DatabaseSync(join(cwd, "host.sqlite"));
const promptEffects = createSharedPromptEffects(db);
const factory = createSharedSessionEngineFactory();
const transfer = createSharedWriterTransfer(db, factory);
const sockets = createSharedRpcSocketAdmission();
const identity = { roomId: "p08-room", paneId: "p08-pane", terminalId: "p08-term", sessionId: "p08-session" };
const plan = { id: "p08-plan", incumbent: "incumbent", successor: "successor", identity };
const model: Model<"openai-completions"> = {
	id: "p08-model",
	name: "P08",
	provider: "p08-provider",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:9/",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16000,
	maxTokens: 4000,
};
const server = createServer((socket) => void sockets.accept(socket).catch(() => {}));
let route: SharedRpcSocketSeat;
let engine: SharedSeatEngine;
const killSelf = () => process.kill(process.pid, "SIGKILL");

async function options(mode?: string) {
	const agentDir = join(cwd, owner);
	mkdirSync(agentDir, { recursive: true });
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noPromptTemplates: true,
	});
	await resourceLoader.reload();
	return {
		seatId: owner,
		cwd,
		agentDir,
		sessionFile,
		expectedSessionId: identity.sessionId,
		flockPath,
		presentationIdentity: mode === "wrong-pane" ? { ...identity, paneId: "wrong" } : identity,
		model: mode === "wrong-model" ? { ...model, id: "wrong" } : model,
		thinkingLevel: (mode === "wrong-effort" ? "low" : "high") as "high" | "low",
		settingsManager,
		resourceLoader,
		createModelRuntime: async () => {
			if (mode === "crash-acquiring") killSelf();
			return ModelRuntime.create({
				credentials: AuthStorage.inMemory(),
				modelsPath: null,
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
		},
	};
}

function register() {
	route = sockets.register(engine, {
		assertGrantAuthority: () => {}, // Isolated fixture authority only.
		identity,
		getTheme: () => theme,
		reportDiagnostics() {},
		authorizeCommand() {},
		promptEffects,
		onShutdownRequested() {},
	});
}

async function command({ op, draft, mode }: { op: string; draft?: string; mode?: string }) {
	const readDraft = () => Buffer.from(draft!, "base64");
	switch (op) {
		case "open":
			engine = await transfer.openIncumbent(plan, owner, await options(mode));
			register();
			return;
		case "grant":
			return route.issueGrant().token;
		case "append":
			return engine.session.sessionManager.appendCustomEntry("p08", owner);
		case "select":
			engine.session.sessionManager.branch("seed");
			return;
		case "unsettled": {
			const effect = promptEffects.begin(
				identity,
				{ type: "prompt", id: "p08-unknown", message: "not sent" },
				model.provider,
				model.id,
				"seed",
			);
			effect.uncertain();
			return;
		}
		case "release":
			// Observe the real adapter's fdatasync, including lock custody at that instant.
			fs.fdatasyncSync = (fd) => {
				const lock = spawnSync(flockPath, ["-xn", "-E", "73", sessionFile, truePath], { timeout: 2000 });
				fdatasyncSyncOriginal(fd);
				writeFileSync(trace, String(lock.status));
			};
			syncBuiltinESMExports();
			if (mode === "crash-released-ack") {
				db.function("crash_cut", () => {
					killSelf();
					return 0;
				});
				db.exec(
					"CREATE TEMP TRIGGER p08_cut BEFORE UPDATE ON shared_writer_transfer_v1 WHEN NEW.phase='released' BEGIN SELECT crash_cut(); END",
				);
			}
			return transfer.release(plan, owner, engine, route, readDraft);
		case "acquire":
			engine = await transfer.acquire(plan, owner, await options(mode), readDraft);
			if (mode === "crash-acquired-ack") killSelf();
			register();
			return {
				pid: process.pid,
				sid: engine.session.sessionId,
				leaf: engine.session.sessionManager.getLeafId(),
				branch: engine.session.sessionManager.getBranch().map((e) => e.id),
				model: engine.session.model?.id,
				effort: engine.session.thinkingLevel,
			};
		case "close":
			await route.close();
			engine.close();
			return;
		default:
			throw new Error(`Unexpected fixture command ${op}`);
	}
}

const fdatasyncSyncOriginal = fdatasyncSync;
process.on("message", (request: Parameters<typeof command>[0]) => {
	void command(request).then(
		(value) => process.send!({ ok: true, value }),
		(error: Error) => process.send!({ ok: false, error: error.message }),
	);
});
server.listen(socketPath, () => process.send!({ ok: true, value: process.pid }));
