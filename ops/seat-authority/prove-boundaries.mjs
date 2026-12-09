/**
 * Boundary proof for `desktop-seat-authority.mjs`, driven through the real host plan.
 *
 * Real pieces: the built `pilot-host.js` (`planPilotSession`, the resolver installed by
 * `configurePilotHostAuthority`), the real `ModelRuntime`, the real invocation fence and the real
 * authority module. Bounded fixtures: a synthetic launcher-records directory, a counting faux
 * provider pair (`faux`, `faux2`) and a session factory that must never run.
 *
 * No real seat, no credential, no provider call and no admission is created here.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PKG = "/home/notroot/.gitbutler-worktrees/pi-upstream/seat-authority/packages/coding-agent";
const RECORDS = mkdtempSync(join(tmpdir(), "seat-records-"));
process.env.PI_SEAT_RECORDS_DIR = RECORDS;

const { ModelRuntime } = await import(`${PKG}/dist/core/model-runtime.js`);
const { fauxAssistantMessage, getApiProvider, registerApiProvider, registerFauxProvider } = await import(
	"/home/notroot/.gitbutler-worktrees/pi-upstream/seat-authority/node_modules/@earendil-works/pi-ai/dist/compat.js"
);
const host = await import(`${PKG}/dist/modes/shared-host/pilot-host.js`);
const { resolveSeatBinding } = await import("./desktop-seat-authority.mjs");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calls = [];
const prompt = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] };

async function seatRuntime(agentDir) {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	for (const providerId of ["faux", "faux2"]) {
		const faux = registerFauxProvider({ models: [{ id: "echo" }] });
		const inner = getApiProvider(faux.api);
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
			`seat-authority-proof-${providerId}`,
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

/** One synthetic seat: its launcher record and its session file. */
function seat(name, model, thinking) {
	const root = mkdtempSync(join(tmpdir(), `seat-${name}-`));
	const sessionDir = join(root, "sessions");
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	for (const dir of [sessionDir, cwd, agentDir]) mkdirSync(dir, { recursive: true });
	const sessionFile = join(sessionDir, `2026-12-08T00-00-00-000Z_${name}.jsonl`);
	const record = { v: 1, origin: "proof", runId: `run-${name}`, paneId: `p-${name}`, cwd, sessionId: `sid-${name}`, sessionFile, model };
	if (thinking !== undefined) record.thinking = thinking;
	writeFileSync(join(RECORDS, `${name}.json`), JSON.stringify(record));
	const runtimes = [];
	const deps = {
		agentDir,
		createModelRuntime: async () => {
			const runtime = await seatRuntime(agentDir);
			runtimes.push(runtime);
			return runtime;
		},
		resolveSeatBinding: host.getPilotHostAuthority(),
		assertSeatAvailable: () => {},
		extensions: "builtin",
		extensionPaths: [],
	};
	const context = {
		clientId: `seat-${name}`,
		cwd,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		spawnHook: (spawn) => spawn,
		requestUI: () => Promise.reject(new Error("no pane is attached")),
	};
	const plan = (asked) => host.planPilotSession({ sessionFile, cwd, env: context.env, clientId: context.clientId, model: asked }, deps);
	return { name, sessionFile, record: join(RECORDS, `${name}.json`), runtimes, deps, context, plan };
}

const results = [];
const check = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// --- the two seats this launcher owns, with different assignments ---------------------------------
const a = seat("a", "faux/echo", "high");
const b = seat("b", "faux2/echo", "off");
// A third session file with NO launcher record.
const unrecorded = (() => {
	const root = mkdtempSync(join(tmpdir(), "seat-none-"));
	const sessionDir = join(root, "sessions");
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	for (const dir of [sessionDir, cwd, agentDir]) mkdirSync(dir, { recursive: true });
	const sessionFile = join(sessionDir, "2026-12-08T00-00-00-000Z_none.jsonl");
	const deps = {
		agentDir,
		createModelRuntime: async () => {
			const runtime = await seatRuntime(agentDir);
			return runtime;
		},
		resolveSeatBinding: host.getPilotHostAuthority(),
		assertSeatAvailable: () => {},
		extensions: "builtin",
		extensionPaths: [],
	};
	const context = {
		clientId: "seat-none",
		cwd,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		spawnHook: (spawn) => spawn,
		requestUI: () => Promise.reject(new Error("no pane is attached")),
	};
	return {
		sessionFile,
		plan: (asked) => host.planPilotSession({ sessionFile, cwd, env: context.env, clientId: context.clientId, model: asked }, deps),
		context,
	};
})();

// --- boundary 1: an unrecorded seat is refused ----------------------------------------------------
const unrecordedBinding = resolveSeatBinding({ sessionFile: unrecorded.sessionFile, clientId: "seat-none" });
check("unrecorded seat: the authority returns no binding", unrecordedBinding === undefined, String(unrecordedBinding));
let unrecordedError = "";
try {
	await unrecorded.plan("faux/echo").create(unrecorded.context);
} catch (error) {
	unrecordedError = error instanceof Error ? error.message : String(error);
}
check("unrecorded seat: the host refuses before any runtime", unrecordedError.includes("no owner binding for this seat"), unrecordedError);

// --- both proper controls ------------------------------------------------------------------------
await a.plan("faux/echo:high").create(a.context);
await b.plan("faux2/echo:off").create(b.context);
const modelA = a.runtimes[0].getModel("faux", "echo");
const modelB = b.runtimes[0].getModel("faux2", "echo");
await a.runtimes[0].complete(modelA, prompt);
await b.runtimes[0].complete(modelB, prompt);
check("both seats reach their own assigned provider exactly once", calls.join(",") === "stream:faux/echo,stream:faux2/echo", calls.join(","));

// --- boundary 2: no cross-seat provider admission ----------------------------------------------
const bindingA = resolveSeatBinding({ sessionFile: a.sessionFile, clientId: "seat-a" });
const bindingB = resolveSeatBinding({ sessionFile: b.sessionFile, clientId: "seat-b" });
check(
	"seat A's authority refuses seat B's provider and model",
	bindingA.authorize({ provider: "faux2", model: "echo", api: modelB.api, baseUrl: modelB.baseUrl, operation: "stream", stage: "invoke" }) === false,
);
check(
	"seat B's authority refuses seat A's provider and model",
	bindingB.authorize({ provider: "faux", model: "echo", api: modelA.api, baseUrl: modelA.baseUrl, operation: "stream", stage: "invoke" }) === false,
);
check(
	"seat A's authority admits its own assignment",
	bindingA.authorize({ provider: "faux", model: "echo", api: modelA.api, baseUrl: modelA.baseUrl, operation: "stream", stage: "invoke" }) === true,
);
let mismatch = "";
try {
	await a.plan("faux2/echo:off").create(a.context);
} catch (error) {
	mismatch = error instanceof Error ? error.message : String(error);
}
check("a pane cannot take seat B's assignment", mismatch.includes("Seat assignment mismatch"), mismatch);

// --- boundary 3: no minted model the seat's record does not carry --------------------------------
calls.length = 0;
const substituted = await a.runtimes[0].complete(a.runtimes[0].getModel("faux2", "echo"), prompt);
check(
	"a model the seat's record does not carry never reaches a provider",
	substituted.stopReason === "error" && calls.length === 0,
	`${substituted.stopReason} ${substituted.errorMessage ?? ""} calls=${calls.length}`,
);
// A record whose model the host's runtime does not have: the authority returns the record's own model,
// and the host refuses it — the authority never substitutes a model it does have.
const c = seat("c", "faux/absent-model", "off");
let absent = "";
try {
	await c.plan("faux/absent-model:off").create(c.context);
} catch (error) {
	absent = error instanceof Error ? error.message : String(error);
}
check("a record naming a model the host lacks is refused, never replaced", absent.includes("is not available in the shared host"), absent);
// A record without a usable model is refused rather than defaulted.
writeFileSync(join(RECORDS, "d.json"), JSON.stringify({ v: 1, sessionFile: join(dirname2(), "d.jsonl"), model: "not-a-model" }));
const dBinding = resolveSeatBinding({ sessionFile: join(dirname2(), "d.jsonl"), clientId: "seat-d" });
check("a record whose model is malformed is refused", dBinding === undefined, String(dBinding));

// --- the authority is CURRENT: a record that changes or vanishes refuses --------------------------
calls.length = 0;
const before = bindingA.authorize({ provider: "faux", model: "echo", api: modelA.api, baseUrl: modelA.baseUrl, operation: "stream", stage: "invoke" });
rmSync(a.record);
const afterRemoval = resolveSeatBinding({ sessionFile: a.sessionFile, clientId: "seat-a" });
const stale = bindingA.authorize({ provider: "faux", model: "echo", api: modelA.api, baseUrl: modelA.baseUrl, operation: "stream", stage: "invoke" });
check("the authority admits while the record stands and refuses once it is gone", before === true && stale === false && afterRemoval === undefined, `before=${before} stale=${stale} rebind=${afterRemoval}`);
const gone = await a.runtimes[0].complete(modelA, prompt);
check("a vanished record stops the invocation before any provider call", gone.stopReason === "error" && calls.length === 0, `${gone.stopReason} ${gone.errorMessage ?? ""} calls=${calls.length}`);

function dirname2() {
	return join(tmpdir(), "seat-authority-malformed");
}

console.log("");
const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ total: results.length, failed: failed.length, failures: failed.map((r) => r.name) }, null, 1));
rmSync(RECORDS, { recursive: true, force: true });
process.exitCode = failed.length === 0 ? 0 : 1;
