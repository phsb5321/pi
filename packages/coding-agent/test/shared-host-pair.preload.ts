// Test owner only. IPC is inherited from the isolated test parent, not exposed on the service socket.
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { theme } from "../src/modes/interactive/theme/theme.ts";
import { configureSharedHost, type SharedHost, type SharedManagedHostSeat } from "../src/shared-host.ts";
import { createTestResourceLoader } from "./utilities.ts";

const directory = process.env.PAIR_DIRECTORY!;
const cwd = dirname(directory);
const provider = "pair-fixture";
const identity = { roomId: "room", paneId: "pane", terminalId: "terminal", sessionId: "pair-session" };
const plan = { id: "pair-plan", incumbent: "epoch-0", successor: "epoch-1", identity };
const model: Model<"openai-completions"> = {
	id: "fixture-model",
	name: "Fixture",
	api: "openai-completions",
	provider,
	baseUrl: "https://pair-fixture.invalid/",
	contextWindow: 64000,
	maxTokens: 1024,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
let seat: SharedManagedHostSeat | undefined;
let editorResynced = false;
const readFrozenDraft = () => readFileSync(join(cwd, "draft"));

configureSharedHost({
	directory,
	managedOnly: process.env.PAIR_MODE !== "ordinary",
	bindAuthority(host) {
		async function handle(op: string) {
			switch (op) {
				case "incumbent":
				case "successor":
				case "ordinary": {
					const options: Parameters<SharedHost["openPersistentSeat"]>[0] = {
						seatId: "seat",
						identity,
						cwd,
						agentDir: cwd,
						model,
						thinkingLevel: "high",
						sessionFile: join(cwd, "seat.jsonl"),
						expectedSessionId: identity.sessionId,
						flockPath: process.env.PI_TEST_FLOCK!,
						resourceLoader: createTestResourceLoader(),
						settingsManager: SettingsManager.inMemory({
							compaction: { enabled: false },
							retry: { enabled: false },
						}),
						async createModelRuntime() {
							const runtime = await ModelRuntime.create({
								credentials: AuthStorage.inMemory(),
								modelsPath: null,
								refreshOnCreate: false,
							});
							runtime.registerProvider(provider, {
								api: model.api,
								baseUrl: model.baseUrl,
								apiKey: "fixture-only",
								models: [model],
								streamSimple() {
									// Commit a durable observable fixture effect, then never deliver a provider response.
									appendFileSync(join(cwd, "effects"), "fixture effect\n", { flush: true });
									return createAssistantMessageEventStream();
								},
							});
							return runtime;
						},
						getTheme: () => theme,
						reportDiagnostics: () => {},
						onShutdownRequested: () => {},
						assertGrantAuthority: () => {},
						authorizeProviderInvocation: () => true, // Isolated fixture authority only.
						authorizeCommand: () => () => {},
					};
					if (op === "ordinary") {
						await host.openPersistentSeat(options);
						return;
					}
					seat = await host.openManagedSeat(
						options,
						op === "incumbent"
							? { plan, epoch: "epoch-0", role: "incumbent", readFrozenDraft }
							: {
									plan,
									epoch: "epoch-1",
									role: "successor",
									readFrozenDraft,
									assertEditorResynced() {
										if (!editorResynced) throw new Error("native editor resync required");
									},
								},
					);
					return;
				}
				case "release":
					return seat!.releaseWriter();
				case "grant":
					return seat!.issueGrant().token;
				case "resync":
					editorResynced = true;
					return;
				case "close":
					await host.close();
					process.disconnect!();
					return;
				default:
					throw new Error("unexpected fixture operation");
			}
		}
		process.on("message", (op: string) => {
			void handle(op).then(
				(value) => process.send?.({ ok: true, value }),
				(error: Error) => process.send?.({ ok: false, error: error.message }),
			);
		});
		process.channel?.unref();
		process.send!({ ok: true, value: process.pid });
	},
});
