/**
 * The provider boundary of a hosted seat.
 *
 * A seat reaches a provider only through the existing shared invocation fence, bound to the model the
 * pane was assigned, with the owner's current authority. This suite drives the real pilot plan, a real
 * `ModelRuntime`, the real fence and a counting faux provider, with a test-only authority: no live
 * provider, no credential and no admission is created here.
 *
 * It proves, before any provider call:
 * - an unauthorized seat is refused before the SDK boundary;
 * - an authorization that goes stale between preparation and invocation is refused at invoke;
 * - a substituted provider is refused by the fence's identity check;
 * - one seat cannot overwrite another seat's binding;
 * - and the authorized control reaches the provider exactly once.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ModelRuntime,
	type SharedProviderAuthority,
	type SharedProviderInvocation,
} from "../../src/core/model-runtime.ts";
import type { SharedClientContext } from "../../src/core/shared-session-host.ts";
import { type PilotPlanDependencies, planPilotSession } from "../../src/modes/shared-host/pilot-host.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

/** Every provider call the faux apis received, in order. */
const calls: string[] = [];

interface Seat {
	readonly deps: PilotPlanDependencies;
	readonly runtimes: ModelRuntime[];
	readonly root: string;
	readonly sessionFile: string;
	readonly context: SharedClientContext;
	/** The real pilot plan for this seat. */
	readonly plan: ReturnType<typeof planPilotSession>;
}

/** A real runtime with two faux providers (`faux` and `faux2`) behind a counting api wrapper. */
async function seatRuntime(agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	for (const providerId of ["faux", "faux2"]) {
		const faux = registerFauxProvider({ models: [{ id: "echo" }] });
		const inner = getApiProvider(faux.api);
		if (!inner) throw new Error("The faux api is not registered");
		registerApiProvider(
			{
				api: faux.api,
				stream: (model, context, options) => {
					calls.push(`stream:${model.provider}/${model.id}`);
					faux.appendResponses([() => fauxAssistantMessage("ok")]);
					return inner.stream(model, context, options);
				},
				streamSimple: (model, context, options) => {
					calls.push(`streamSimple:${model.provider}/${model.id}`);
					faux.appendResponses([() => fauxAssistantMessage("ok")]);
					return inner.streamSimple(model, context, options);
				},
			},
			`pilot-fence-${providerId}`,
		);
		runtime.registerProvider(providerId, {
			baseUrl: faux.models[0].baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: faux.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
			})),
		});
	}
	return runtime;
}

function seat(authorize: SharedProviderAuthority, model = "faux/echo"): Seat {
	const root = mkdtempSync(join(tmpdir(), "pi-fence-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "cwd");
	const sessionDir = join(root, "sessions");
	for (const dir of [agentDir, cwd, sessionDir]) mkdirSync(dir, { recursive: true });
	const sessionFile = join(sessionDir, "2026-12-07T00-00-00-000Z_77777777-7777-4777-8777-777777777777.jsonl");
	const runtimes: ModelRuntime[] = [];
	const deps: PilotPlanDependencies = {
		agentDir,
		createModelRuntime: async () => {
			const runtime = await seatRuntime(agentDir);
			runtimes.push(runtime);
			return runtime;
		},
		authorizeProviderInvocation: authorize,
		assertSeatAvailable: () => {},
		extensions: "builtin",
		extensionPaths: [],
	};
	const context: SharedClientContext = {
		clientId: "seat-test",
		cwd,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		spawnHook: (spawn) => spawn,
	};
	const plan = planPilotSession({ sessionFile, cwd, env: context.env, model }, deps);
	return { deps, runtimes, root, sessionFile, context, plan };
}

const admit: SharedProviderAuthority = () => true;
const refuse: SharedProviderAuthority = () => false;
const prompt = { messages: [{ role: "user" as const, content: "hello", timestamp: Date.now() }] };

describe("shared pilot provider fence: a seat reaches a provider only under the owner's authority", () => {
	const roots: string[] = [];
	afterEach(() => {
		calls.length = 0;
		while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
	});

	function tracked(authorize: SharedProviderAuthority, model?: string): Seat {
		const created = seat(authorize, model);
		roots.push(created.root);
		return created;
	}

	it("refuses an unauthorized seat before the SDK boundary and before any provider call", async () => {
		const s = tracked(refuse);
		await expect(s.plan.create(s.context)).rejects.toThrow("Shared provider invocation refused by current owner");
		expect(s.runtimes).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	it("refuses a seat with no assigned model instead of choosing one", async () => {
		const s = tracked(admit, "");
		await expect(s.plan.create(s.context)).rejects.toThrow("needs an assigned model");
		expect(s.runtimes).toHaveLength(0);
		expect(calls).toEqual([]);
	});

	it("refuses an authorization that goes stale between preparation and invocation", async () => {
		const stale: SharedProviderAuthority = (invocation: SharedProviderInvocation) => invocation.stage === "prepare";
		const s = tracked(stale);
		await s.plan.create(s.context);
		expect(calls).toEqual([]);
		const model = s.runtimes[0].getModel("faux", "echo");
		if (!model) throw new Error("the seat runtime has no faux/echo");
		// The refusal is the stream's error, not a throw: the provider was never reached.
		const answer = await s.runtimes[0].complete(model, prompt);
		expect(answer.stopReason).toBe("error");
		expect(answer.errorMessage).toContain("Shared provider invocation refused by current owner");
		expect(calls).toEqual([]);
	});

	it("refuses a substituted provider before any provider call", async () => {
		const s = tracked(admit);
		await s.plan.create(s.context);
		const other = s.runtimes[0].getModel("faux2", "echo");
		if (!other) throw new Error("the seat runtime has no faux2/echo");
		const answer = await s.runtimes[0].complete(other, prompt);
		expect(answer.stopReason).toBe("error");
		expect(answer.errorMessage).toContain("Shared provider invocation identity mismatch");
		expect(calls).toEqual([]);
	});

	it("accepts the authorized control and reaches the provider exactly once", async () => {
		const s = tracked(admit);
		await s.plan.create(s.context);
		const model = s.runtimes[0].getModel("faux", "echo");
		if (!model) throw new Error("the seat runtime has no faux/echo");
		const answer = await s.runtimes[0].complete(model, prompt);
		expect(answer.role).toBe("assistant");
		expect(calls).toEqual(["stream:faux/echo"]);
	});

	it("gives every seat its own runtime and refuses a second binding on one", async () => {
		const first = tracked(admit);
		await first.plan.create(first.context);
		const second = tracked(admit);
		await second.plan.create(second.context);
		expect(first.runtimes[0]).not.toBe(second.runtimes[0]);
		const model = first.runtimes[0].getModel("faux", "echo");
		if (!model) throw new Error("the seat runtime has no faux/echo");
		expect(() => first.runtimes[0].bindSharedInvocationFence(model, admit)).toThrow("already bound");
		// The first seat still answers under its own binding.
		await first.runtimes[0].complete(model, prompt);
		expect(calls).toEqual(["stream:faux/echo"]);
	});
});
