/**
 * The provider boundary of a hosted seat.
 *
 * A seat reaches a provider only through the existing shared invocation fence, bound to the model the
 * trusted owner assigned to that seat, with that seat's current authority. The caller's `--model` never
 * decides it. This suite drives the real pilot plan, a real `ModelRuntime`, the real fence and a counting
 * faux provider, with test-only bindings: no live provider, no credential and no admission.
 *
 * It proves, before any provider call:
 * - a seat with no owner binding, or a binding without authority, is refused;
 * - a caller that asks for another seat's provider/model, or for a thinking level the seat was not
 *   assigned, is refused before a runtime, an SDK or a provider exists;
 * - an authorization that goes stale between preparation and invocation is refused at invoke;
 * - a substituted provider is refused by the fence's identity check;
 * - one seat cannot overwrite another seat's binding;
 * - and both proper controls reach their own provider exactly once.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
import {
	type PilotPlanDependencies,
	type PilotSeatBinding,
	type PilotSeatIdentity,
	planPilotSession,
} from "../../src/modes/shared-host/pilot-host.ts";
import { PilotOpener } from "../../src/modes/shared-host/pilot-opener.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

/** Every provider call the faux apis received, in order. */
const calls: string[] = [];

interface Seat {
	readonly deps: PilotPlanDependencies;
	readonly runtimes: ModelRuntime[];
	readonly root: string;
	readonly sessionFile: string;
	readonly context: SharedClientContext;
}

/** A real runtime with two faux providers (`faux` and `faux2`) behind a counting api wrapper. */
async function seatRuntime(agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	for (const providerId of ["faux", "faux2"]) {
		const faux = registerFauxProvider({ models: [{ id: "echo", reasoning: providerId === "faux" }] });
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

const admit: SharedProviderAuthority = () => true;

/** Two distinct owner assignments, keyed by the canonical session file. */
const ASSIGNMENTS = new Map<string, PilotSeatBinding>([
	["a", { provider: "faux", model: "echo", thinking: "high", authorize: admit }],
	["b", { provider: "faux2", model: "echo", thinking: "off", authorize: admit }],
]);

/** The owner's answer for a canonical seat: the assignment is selected by the session file itself. */
function assignmentFor(identity: PilotSeatIdentity): PilotSeatBinding | undefined {
	const name = basename(identity.sessionFile)
		.replace(/\.jsonl$/, "")
		.at(-1);
	return name === "a" || name === "b" ? ASSIGNMENTS.get(name) : undefined;
}

function seat(name: string, resolver: (identity: PilotSeatIdentity) => PilotSeatBinding | undefined): Seat {
	const root = mkdtempSync(join(tmpdir(), "pi-fence-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "cwd");
	const sessionDir = join(root, "sessions");
	for (const dir of [agentDir, cwd, sessionDir]) mkdirSync(dir, { recursive: true });
	const sessionFile = join(sessionDir, `2026-12-07T00-00-00-000Z_77777777-7777-4777-8777-777777777777${name}.jsonl`);
	const runtimes: ModelRuntime[] = [];
	const deps: PilotPlanDependencies = {
		agentDir,
		createModelRuntime: async () => {
			const runtime = await seatRuntime(agentDir);
			runtimes.push(runtime);
			return runtime;
		},
		resolveSeatBinding: resolver,
		assertSeatAvailable: () => {},
		extensions: "builtin",
		extensionPaths: [],
	};
	const context: SharedClientContext = {
		clientId: `seat-${name}`,
		cwd,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		spawnHook: (spawn) => spawn,
		// No pane is attached in this suite: an extension that asks the pane is refused.
		requestUI: () => Promise.reject(new Error("no pane is attached")),
	};
	return { deps, runtimes, root, sessionFile, context };
}

function planFor(s: Seat, asked?: string) {
	return planPilotSession(
		{
			sessionFile: s.sessionFile,
			cwd: s.context.cwd,
			env: s.context.env,
			clientId: s.context.clientId,
			model: asked,
		},
		s.deps,
	);
}

const prompt = { messages: [{ role: "user" as const, content: "hello", timestamp: Date.now() }] };

describe("shared pilot provider fence: a seat reaches a provider only under its own owner assignment", () => {
	const roots: string[] = [];
	afterEach(() => {
		calls.length = 0;
		while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
	});

	function tracked(name: string, resolver: (identity: PilotSeatIdentity) => PilotSeatBinding | undefined): Seat {
		const created = seat(name, resolver);
		roots.push(created.root);
		return created;
	}

	// Only the registration callback runs. There is no host process, socket, relay or live assignment.
	async function detached() {
		let originalActive = true;
		const initial: PilotSeatBinding = {
			provider: "faux",
			model: "echo",
			thinking: "high",
			authorize: () => originalActive,
		};
		let current: PilotSeatBinding | undefined = initial;
		const resolve = vi.fn(() => current);
		const s = tracked("a", resolve);
		const request = { sessionFile: s.sessionFile, cwd: s.context.cwd, env: s.context.env, model: "faux/echo:high" };
		const opener = new PilotOpener(
			{ sessionsDir: s.root, plan: (input) => planPilotSession(input, s.deps) },
			{
				isAttached: () => false,
				releaseIdle: async () => undefined,
				async register(registration) {
					const session = await registration.open({ ...s.context, clientId: registration.clientId });
					await session.dispose();
					return session.sessionId;
				},
			},
		);
		const { clientId } = await opener.open(request);
		opener.release(clientId);
		return {
			initial,
			resolve,
			s,
			clientId,
			reopen: (model?: string) =>
				opener.open({ ...request, clientId: "caller", model }).then((seat) => seat.clientId),
			release: () => opener.release(clientId),
			assign: (next?: PilotSeatBinding) => {
				current = next;
			},
			revoke: () => {
				originalActive = false;
			},
		};
	}

	it("checks the caller's selection on reattach and leaves one claim for a valid retry", async () => {
		const a = await detached();
		for (const model of ["faux2/echo:high", "faux/other:high", "faux/echo:off", "faux/echo"])
			await expect(a.reopen(model)).rejects.toThrow("Seat assignment mismatch");
		await expect(a.reopen("bad selector")).rejects.toThrow("is not provider/model");
		const first = a.reopen("faux/echo:high");
		await expect(a.reopen()).rejects.toThrow("already has a writer");
		await expect(first).resolves.toBe(a.clientId);
		await expect(a.reopen()).rejects.toThrow("already has a writer");
		a.release();
		await expect(a.reopen()).resolves.toBe(a.clientId);
		expect(a.resolve).toHaveBeenLastCalledWith({ sessionFile: a.s.sessionFile, clientId: a.clientId });
		expect(a.s.runtimes).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	it("requires the current assignment and the original seat's authority even without a selector", async () => {
		const a = await detached();
		a.assign();
		await expect(a.reopen()).rejects.toThrow("no owner binding");
		for (const change of [
			{ provider: "faux2" },
			{ model: "other" },
			{ api: "other" },
			{ thinking: "off" as const },
		]) {
			a.assign({ ...a.initial, ...change });
			await expect(a.reopen()).rejects.toThrow("Seat assignment changed");
		}
		a.assign({ ...a.initial, authorize: () => false });
		await expect(a.reopen()).rejects.toThrow("refused by current owner");
		a.assign({ ...a.initial, authorize: admit });
		await expect(a.reopen()).resolves.toBe(a.clientId);
		a.release();
		a.revoke();
		await expect(a.reopen("faux/echo:high")).rejects.toThrow("refused by current owner");
		expect(a.s.runtimes).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	it("accepts both proper controls: each seat reaches its own assigned provider exactly once", async () => {
		const a = tracked("a", assignmentFor);
		await planFor(a, "faux/echo:high").create(a.context);
		const b = tracked("b", assignmentFor);
		await planFor(b, "faux2/echo:off").create(b.context);
		const modelA = a.runtimes[0].getModel("faux", "echo");
		const modelB = b.runtimes[0].getModel("faux2", "echo");
		if (!modelA || !modelB) throw new Error("the seat runtimes lost their assigned models");
		await a.runtimes[0].complete(modelA, prompt);
		await b.runtimes[0].complete(modelB, prompt);
		expect(calls).toEqual(["stream:faux/echo", "stream:faux2/echo"]);
	});

	it("refuses seat A asking for seat B's provider and model, before a runtime, an SDK or a provider", async () => {
		const a = tracked("a", assignmentFor);
		await expect(planFor(a, "faux2/echo:off").create(a.context)).rejects.toThrow("Seat assignment mismatch");
		expect(a.runtimes).toHaveLength(0);
		expect(calls).toEqual([]);
	});

	it("refuses a thinking level the seat was not assigned, before a runtime, an SDK or a provider", async () => {
		const a = tracked("a", assignmentFor);
		await expect(planFor(a, "faux/echo:off").create(a.context)).rejects.toThrow("Seat assignment mismatch");
		expect(a.runtimes).toHaveLength(0);
		expect(calls).toEqual([]);
	});

	it("refuses a seat with no owner binding", async () => {
		const s = tracked("none", () => undefined);
		await expect(planFor(s, "faux/echo").create(s.context)).rejects.toThrow("no owner binding for this seat");
		expect(s.runtimes).toHaveLength(0);
		expect(calls).toEqual([]);
	});

	it("refuses a binding that carries no authority", async () => {
		const s = tracked("a", () => ({ provider: "faux", model: "echo" }) as unknown as PilotSeatBinding);
		await expect(planFor(s, "faux/echo").create(s.context)).rejects.toThrow("carries no authority");
		expect(s.runtimes).toHaveLength(0);
		expect(calls).toEqual([]);
	});

	it("resolves an extension-only assignment after loading providers, without retaining it on reset", async () => {
		const authorize = vi.fn(admit);
		const s = tracked("a", () => ({ provider: "seat-only", model: "custom", api: "anthropic-messages", authorize }));
		const extension = join(s.root, "provider.ts");
		writeFileSync(
			extension,
			`export default function(pi) {
				pi.registerProvider("seat-only", {
					api: "anthropic-messages", baseUrl: "https://seat.invalid", apiKey: "offline",
					models: [{ id: "custom", name: "custom", reasoning: false, input: ["text"],
						contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
				});
			}`,
		);
		const session = await planFor(
			{ ...s, deps: { ...s.deps, extensions: "launcher", extensionPaths: [extension] } },
			"seat-only/custom",
		).create(s.context);
		try {
			expect(session.model).toMatchObject({ provider: "seat-only", id: "custom", api: "anthropic-messages" });
			expect(authorize).toHaveBeenCalledWith(
				expect.objectContaining({ baseUrl: "https://seat.invalid", stage: "prepare" }),
			);
			const runtime = s.runtimes[0];
			await runtime.resetHostedProviders();
			expect(runtime.getModel("seat-only", "custom")).toBeUndefined();
			expect(runtime.getModel("faux", "echo")).toBeDefined();
			expect(calls).toEqual([]);
		} finally {
			await session.dispose();
		}
	});

	it("refuses an assigned api the catalog model does not have", async () => {
		const s = tracked("a", () => ({
			provider: "faux",
			model: "echo",
			api: "not-the-assigned-api",
			authorize: admit,
		}));
		await expect(planFor(s, "faux/echo").create(s.context)).rejects.toThrow("api mismatch");
		expect(s.runtimes).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	it("refuses an owner-assigned thinking level the runtime model does not support", async () => {
		const authorize = vi.fn(admit);
		const s = tracked("b", () => ({ provider: "faux2", model: "echo", thinking: "high", authorize }));
		const opening = planFor(s)
			.create(s.context)
			.then((session) => session.dispose());
		await expect(opening).rejects.toThrow("Seat assignment thinking mismatch");
		expect(s.runtimes).toHaveLength(1);
		expect(authorize).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	it("refuses an unauthorized seat before the SDK boundary and before any provider call", async () => {
		const s = tracked("a", () => ({ provider: "faux", model: "echo", authorize: () => false }));
		await expect(planFor(s, "faux/echo").create(s.context)).rejects.toThrow(
			"Shared provider invocation refused by current owner",
		);
		expect(s.runtimes).toHaveLength(1);
		expect(calls).toEqual([]);
	});

	it("refuses an authorization that goes stale between preparation and invocation", async () => {
		const stale: SharedProviderAuthority = (invocation: SharedProviderInvocation) => invocation.stage === "prepare";
		const s = tracked("a", () => ({ provider: "faux", model: "echo", authorize: stale }));
		await planFor(s, "faux/echo").create(s.context);
		expect(calls).toEqual([]);
		const model = s.runtimes[0].getModel("faux", "echo");
		if (!model) throw new Error("the seat runtime has no faux/echo");
		const answer = await s.runtimes[0].complete(model, prompt);
		expect(answer.stopReason).toBe("error");
		expect(answer.errorMessage).toContain("Shared provider invocation refused by current owner");
		expect(calls).toEqual([]);
	});

	it("refuses a substituted provider before any provider call", async () => {
		const s = tracked("a", () => ({ provider: "faux", model: "echo", authorize: admit }));
		await planFor(s, "faux/echo").create(s.context);
		const other = s.runtimes[0].getModel("faux2", "echo");
		if (!other) throw new Error("the seat runtime has no faux2/echo");
		const answer = await s.runtimes[0].complete(other, prompt);
		expect(answer.stopReason).toBe("error");
		expect(answer.errorMessage).toContain("Shared provider invocation identity mismatch");
		expect(calls).toEqual([]);
	});

	it("gives every seat its own runtime and refuses a second binding on one", async () => {
		const first = tracked("a", () => ({ provider: "faux", model: "echo", authorize: admit }));
		await planFor(first, "faux/echo").create(first.context);
		const second = tracked("b", () => ({ provider: "faux2", model: "echo", authorize: admit }));
		await planFor(second, "faux2/echo").create(second.context);
		expect(first.runtimes[0]).not.toBe(second.runtimes[0]);
		const model = first.runtimes[0].getModel("faux", "echo");
		if (!model) throw new Error("the seat runtime has no faux/echo");
		expect(() => first.runtimes[0].bindSharedInvocationFence(model, admit)).toThrow("already bound");
		await first.runtimes[0].complete(model, prompt);
		expect(calls).toEqual(["stream:faux/echo"]);
	});
});
