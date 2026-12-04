import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, InlineExtension } from "../../src/core/extensions/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const SEAT = "PI_TEST_EXTENSION_SESSION_SEAT";
const HOST_ONLY = "PI_TEST_EXTENSION_SESSION_HOST_ONLY";

describe("extension session environment", () => {
	const harnesses: Harness[] = [];
	const roots: string[] = [];

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
		vi.unstubAllEnvs();
	});

	it("keeps hosted cwd and env separate in concurrent handlers, tools and commands", async () => {
		vi.stubEnv(SEAT, "host");
		vi.stubEnv(HOST_ONLY, "host only");
		const hostCwd = process.cwd();
		const root = mkdtempSync(join(tmpdir(), "pi-extension-session-env-"));
		roots.push(root);

		async function setup(label: string) {
			const cwd = join(root, label);
			mkdirSync(cwd);
			const extensionEnv = { [SEAT]: label };
			const seen: Array<{ kind: string; cwd: string; seat: string | undefined }> = [];
			const capture = (kind: string, ctx: ExtensionContext) => {
				const entry = { kind, cwd: ctx.cwd, seat: ctx.env[SEAT] };
				seen.push(entry);
				expect(ctx.env[HOST_ONLY]).toBeUndefined();
				expect(Object.isFrozen(ctx.env)).toBe(true);
				return JSON.stringify(entry);
			};
			const extension: InlineExtension = (pi) => {
				pi.on("agent_start", (_event, ctx) => {
					capture("handler", ctx);
				});
				pi.registerTool({
					name: "read_session_env",
					label: "Read session env",
					description: "Read the synthetic session marker.",
					parameters: Type.Object({}),
					async execute(_id, _params, _signal, _onUpdate, ctx) {
						return { content: [{ type: "text", text: capture("tool", ctx) }], details: undefined };
					},
				});
				pi.registerCommand("read-session-env", {
					handler: async (_args, ctx) => {
						capture("command", ctx);
					},
				});
			};
			const extensionsResult = await createTestExtensionsResult([extension], cwd);
			extensionsResult.runtime.sessionEnv = extensionEnv;
			const resourceLoader = createTestResourceLoader({ extensionsResult });
			const harness = await createHarness({ cwd, resourceLoader });
			harnesses.push(harness);
			extensionEnv[SEAT] = "caller mutated input";
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("read_session_env", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			return { harness, cwd, label, seen };
		}

		const a = await setup("left");
		const b = await setup("right");
		await Promise.all([a.harness.session.prompt("read marker"), b.harness.session.prompt("read marker")]);
		await Promise.all([a.harness.session.prompt("/read-session-env"), b.harness.session.prompt("/read-session-env")]);

		for (const { harness, cwd, label, seen } of [a, b]) {
			expect(seen).toEqual(["handler", "tool", "command"].map((kind) => ({ kind, cwd, seat: label })));
			expect(JSON.parse(getMessageText(getToolResult(harness, "read_session_env")))).toEqual(seen[1]);
		}
		expect(process.env[SEAT]).toBe("host");
		expect(process.env[HOST_ONLY]).toBe("host only");
		expect(process.cwd()).toBe(hostCwd);
	});

	it("defaults to the live process environment only when no session snapshot is provided", async () => {
		vi.stubEnv(SEAT, "initial");
		const envs: Array<ExtensionContext["env"]> = [];
		const extension: InlineExtension = (pi) => {
			pi.registerCommand("read-session-env", {
				handler: async (_args, ctx) => {
					envs.push(ctx.env);
				},
			});
		};
		const options = { extensionFactories: [extension] };
		const standalone = await createHarness(options);
		harnesses.push(standalone);
		const extensionsResult = await createTestExtensionsResult([extension]);
		extensionsResult.runtime.sessionEnv = {};
		const resourceLoader = createTestResourceLoader({ extensionsResult });
		const hosted = await createHarness({ resourceLoader });
		harnesses.push(hosted);

		vi.stubEnv(SEAT, "updated");
		await standalone.session.prompt("/read-session-env");
		await hosted.session.prompt("/read-session-env");
		expect(envs).toHaveLength(2);
		expect(envs[0] === process.env).toBe(true);
		expect(envs[0]?.[SEAT]).toBe("updated");
		expect(envs[1] !== undefined && envs[1] !== process.env).toBe(true);
		expect(envs[1]?.[SEAT]).toBeUndefined();
	});
});
