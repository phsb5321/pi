// PI_AUTHORITY_TEST_PACKAGE=/absolute/fleet-source node --test ops/seat-authority/desktop-seat-authority.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTrustedRoot } from "../../packages/coding-agent/test/fixtures/trusted-root.ts";
import { loadSeatAuthority } from "./desktop-seat-authority.mjs";

assert(process.env.PI_OFFLINE === "1", "Run the package test offline");
assert(process.env.PI_AUTHORITY_TEST_PACKAGE, "Name the immutable package to test");
const pkg = process.env.PI_AUTHORITY_TEST_PACKAGE;
const hostEntry = join(pkg, "dist/shared-pilot-host.js");
const source = fileURLToPath(new URL("./desktop-seat-authority.mjs", import.meta.url));
const importPackage = (path) => import(pathToFileURL(join(pkg, path)).href);

function setup(t, instance) {
	const root = makeTrustedRoot("seat-authority-");
	const assignments = instance ? join(root, "pi-shared-host-assignments", instance) : join(root, "assignments");
	const sessions = join(root, "sessions");
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(assignments, { recursive: true, mode: 0o700 });
	for (const path of [sessions, agentDir, cwd]) mkdirSync(path);
	const previous = process.env.PI_SEAT_ASSIGNMENT_DIR;
	process.env.PI_SEAT_ASSIGNMENT_DIR = assignments;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_SEAT_ASSIGNMENT_DIR;
		else process.env.PI_SEAT_ASSIGNMENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	return { root, assignments, sessions, agentDir, cwd };
}

function record(f, id = "alpha") {
	const now = Date.now();
	return {
		id,
		sessionFile: join(f.sessions, `${id}.jsonl`),
		provider: id === "beta" ? "anthropic" : "openai",
		model: id === "beta" ? "claude-haiku-4-5" : "gpt-5.4-mini",
		thinking: "low",
		api: id === "beta" ? "anthropic-messages" : "openai-responses",
		privacy: "public",
		issuedAt: now - 10_000,
		expiresAt: now + 600_000,
	};
}

function cli(args, { input, env } = {}) {
	return spawnSync(process.execPath, [source, ...args], {
		encoding: "utf8",
		input: input === undefined ? undefined : JSON.stringify(input),
		env: { ...process.env, ...env },
		timeout: 8000,
	});
}

function write(assignment) {
	const result = cli(["write", hostEntry], { input: assignment });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), assignment);
}

function persistedRecord(f, assignment) {
	const path = join(f.assignments, `${assignment.id}.json`);
	writeFileSync(path, JSON.stringify(assignment), { mode: 0o600 });
	return path;
}

test("requires an explicit owner-only awake store; rejects a named or configured sleep store", (t) => {
	const f = setup(t);
	const sleeping = join(f.root, "pi-seat-sleep");
	const alternate = join(f.root, "configured-sleep");
	mkdirSync(sleeping, { mode: 0o700 });
	mkdirSync(alternate, { mode: 0o700 });
	const input = record(f);
	for (const [env, message] of [
		[{ PI_SEAT_ASSIGNMENT_DIR: "" }, /Set PI_SEAT_ASSIGNMENT_DIR/],
		[{ PI_SEAT_ASSIGNMENT_DIR: sleeping }, /seat-sleep store/],
		[{ PI_SEAT_ASSIGNMENT_DIR: alternate, PI_SEAT_SLEEP_DIR: alternate }, /seat-sleep store/],
	]) {
		const result = cli(["write", hostEntry], { input, env });
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, message);
	}
	chmodSync(f.assignments, 0o755);
	const badMode = cli(["write", hostEntry], { input });
	assert.equal(badMode.status, 1);
	assert.match(badMode.stderr, /mode 0700/);
});

test("writer readback and tombstone survive a new process; IDs and paths are not overwritten", async (t) => {
	const f = setup(t);
	const a = record(f);
	const { resolveSeatBinding } = await loadSeatAuthority(hostEntry);
	assert.equal(resolveSeatBinding(a), undefined);
	write(a);
	const path = join(f.assignments, "alpha.json");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), a);
	assert.equal(lstatSync(path).mode & 0o777, 0o600);
	assert.equal(resolveSeatBinding(a).api, a.api);
	for (const collision of [
		{ ...a, id: "alias" },
		{ ...a, sessionFile: join(f.sessions, "different.jsonl") },
	]) {
		assert.equal(cli(["write", hostEntry], { input: collision }).status, 1);
	}
	const lock = join(f.assignments, ".writer.lock");
	writeFileSync(lock, "", { mode: 0o600 });
	assert.equal(cli(["write", hostEntry], { input: record(f, "beta") }).status, 1);
	for (let i = 0; i < 2; i++) {
		const result = cli(["revoke", hostEntry, a.id]);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { id: a.id, revoked: true });
	}
	rmSync(lock);
	assert.equal(lstatSync(join(f.assignments, "alpha.revoked")).mode & 0o777, 0o600);
	const reopened = await loadSeatAuthority(hostEntry);
	assert.equal(reopened.resolveSeatBinding(a), undefined);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), a);
	rmSync(path);
	const refused = cli(["write", hostEntry], { input: a });
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /revoked/);
});

test("keeps exact catalog API and effort checks and validates the record schema", async (t) => {
	const f = setup(t);
	const a = record(f);
	const authority = await loadSeatAuthority(hostEntry);
	for (const input of [
		{ ...a, provider: "fixture-runtime", thinking: "maybe" },
		{ ...a, provider: "fixture-runtime", api: " " },
		{ ...a, model: "gpt-4.1", thinking: "high" },
		{ ...a, api: "openai-completions" },
		{ ...a, thinking: "maybe" },
		{ ...a, privacy: "default" },
		{ ...a, api: undefined },
		{ ...a, grant: "not-an-assignment" },
		{ ...a, id: "../alpha" },
	]) {
		assert.throws(
			() => authority.writeAssignment(input),
			/Invalid awake seat assignment|disagrees with the package catalog/,
		);
	}
	const result = cli(["write", hostEntry], { input: a, env: { PI_SEAT_CATALOG_DIR: "/no-such-catalog" } });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), a);
});

const customProvider = "fixture-runtime";
const customModel = "custom-chat";
const customApi = "openai-completions";
for (const [name, overrides, refusal] of [
	["binds an assigned custom provider/model from models.json", {}, undefined],
	[
		"refuses an assigned unknown model at open",
		{ provider: "openai", model: "missing-from-runtime" },
		/not available in the shared host/,
	],
	[
		"refuses an assigned custom model with the wrong API at open",
		{ api: "openai-responses" },
		/Seat assignment api mismatch/,
	],
]) {
	test(name, async (t) => {
		const f = setup(t);
		const assignment = {
			...record(f),
			provider: customProvider,
			model: customModel,
			api: customApi,
			thinking: "off",
			...overrides,
		};
		const modelsPath = join(f.agentDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[customProvider]: {
						baseUrl: "https://runtime.fixture.invalid/v1",
						apiKey: "offline-test-only",
						api: customApi,
						models: [{ id: customModel }],
					},
				},
			}),
		);
		write(assignment);
		const { resolveSeatBinding } = await loadSeatAuthority(hostEntry);
		const { planPilotSession } = await importPackage("dist/modes/shared-host/pilot-host.js");
		const { ModelRuntime } = await importPackage("dist/core/model-runtime.js");
		const env = { PATH: process.env.PATH };
		const opened = planPilotSession(
			{ sessionFile: assignment.sessionFile, cwd: f.cwd, env },
			{
				agentDir: f.agentDir,
				resolveSeatBinding,
				createModelRuntime: () => ModelRuntime.create({ authPath: join(f.agentDir, "auth.json"), modelsPath }),
				assertSeatAvailable() {},
				extensions: "builtin",
				extensionPaths: [],
			},
		).create({ cwd: f.cwd, env, spawnHook: (input) => input });
		if (refusal) {
			await assert.rejects(opened, refusal);
			return;
		}
		const session = await opened;
		t.after(() => session.dispose());
		assert.equal(session.model.provider, customProvider);
		assert.equal(session.model.id, customModel);
		assert.equal(session.model.api, customApi);
		assert.equal(session.thinkingLevel, "off");
		const binding = resolveSeatBinding(assignment);
		assert.equal(binding.authorize(assignment), true);
		assert.equal(binding.authorize({ ...assignment, api: "openai-responses" }), false);
	});
}

test("missing, stale, premature, ambiguous, malformed and unsafe assignments fail closed", async (t) => {
	const f = setup(t);
	const a = record(f);
	const { resolveSeatBinding } = await loadSeatAuthority(hostEntry);
	assert.equal(resolveSeatBinding(a), undefined);
	for (const inactive of [
		{ ...a, expiresAt: Date.now() - 1 },
		{ ...a, issuedAt: Date.now() + 50_000 },
		{ ...a, api: "invalid" },
		{ ...a, privacy: "private" },
	]) {
		persistedRecord(f, inactive);
		assert.equal(resolveSeatBinding(a), undefined);
	}
	const path = persistedRecord(f, a);
	assert.ok(resolveSeatBinding(a));
	const extra = persistedRecord(f, { ...a, id: "shadow", expiresAt: Date.now() - 1 });
	assert.equal(resolveSeatBinding(a), undefined);
	rmSync(extra);
	chmodSync(path, 0o644);
	assert.equal(resolveSeatBinding(a), undefined);
	chmodSync(path, 0o600);
	symlinkSync(path, join(f.assignments, "alias.json"));
	assert.equal(resolveSeatBinding(a), undefined);
	rmSync(join(f.assignments, "alias.json"));
	symlinkSync(path, a.sessionFile);
	assert.equal(resolveSeatBinding(a), undefined);
	rmSync(a.sessionFile);
	writeFileSync(path, "not JSON");
	assert.equal(resolveSeatBinding(a), undefined);
});

for (const [privacy, other] of [
	["public", "private"],
	["private", "public"],
]) {
	test(`${privacy} host refuses ${other} assignments on open, invocation and restart`, async (t) => {
		const f = setup(t, `side-projects-${other}-${privacy}-12`);
		const a = { ...record(f), privacy };
		const wrong = { ...a, privacy: other };
		const authority = await loadSeatAuthority(hostEntry);
		assert.throws(() => authority.writeAssignment(wrong), /wrong host class/);
		authority.writeAssignment(a);
		const binding = authority.resolveSeatBinding(a);
		const request = { provider: a.provider, model: a.model, api: a.api };
		assert.equal(binding.authorize({ ...request, stage: "prepare" }), true);
		assert.equal(binding.authorize({ ...request, stage: "invoke" }), true);
		persistedRecord(f, wrong);
		assert.equal(binding.authorize({ ...request, stage: "prepare" }), false);
		assert.equal(binding.authorize({ ...request, stage: "invoke" }), false);
		assert.equal(authority.resolveSeatBinding(a), undefined);
		assert.equal((await loadSeatAuthority(hostEntry)).resolveSeatBinding(wrong), undefined);
	});
}

for (const instance of ["side-projects-unknown-1", "side-projects", ".room-public-1", "room-public-one"]) {
	test(`unclassified host ${instance} cannot claim either class`, async (t) => {
		const f = setup(t, instance);
		const authority = await loadSeatAuthority(hostEntry);
		for (const privacy of ["public", "private"]) {
			const a = { ...record(f), privacy };
			persistedRecord(f, a);
			assert.equal(authority.resolveSeatBinding(a), undefined);
		}
	});
}

test("existing binding does not adopt changes to privacy, thinking, issuance, or provider identity", async (t) => {
	const f = setup(t);
	const a = record(f);
	const authority = await loadSeatAuthority(hostEntry);
	write(a);
	const binding = authority.resolveSeatBinding(a);
	const invocation = { provider: a.provider, model: a.model, api: a.api, stage: "invoke" };
	assert.equal(binding.authorize(invocation), true);
	assert.equal(binding.authorize({ ...invocation, provider: "anthropic", api: "anthropic-messages" }), false);
	for (const change of [
		{ privacy: "private" },
		{ thinking: "high" },
		{ expiresAt: a.expiresAt + 1 },
		{ issuedAt: a.issuedAt - 1 },
		{ api: "openai-completions" },
	]) {
		persistedRecord(f, { ...a, ...change });
		assert.equal(binding.authorize(invocation), false);
	}
});

test(
	"real host entry accepts the preload through a symlink (same package, same module instance)",
	{ timeout: 18_000 },
	async (t) => {
		const f = setup(t);
		const symlink = join(f.root, "host-entry");
		symlinkSync(hostEntry, symlink);
		const socketDir = join(f.root, "socket");
		mkdirSync(socketDir, { mode: 0o700 });
		const child = spawn(
			process.execPath,
			[
				"--import",
				source,
				symlink,
				"--sessions",
				f.sessions,
				"--socket-dir",
				socketDir,
				"--agent-dir",
				f.agentDir,
				"--extensions",
				"builtin",
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		const exit = once(child, "exit");
		let output = "";
		let timer;
		const ready = new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`Host never became ready: ${output}`)), 10_000);
			child.stdout.on("data", (data) => {
				output += data;
				if (output.includes(" ready pid ")) resolve();
			});
			child.stderr.on("data", (data) => {
				output += data;
			});
			void exit.then(([code]) => reject(new Error(`Host exited ${code}: ${output}`)), reject);
		});
		try {
			await ready;
			const socketPath = join(socketDir, "host.sock");
			const socket = lstatSync(socketPath);
			assert.ok(socket.isSocket());
			assert.equal(socket.mode & 0o777, 0o600);

			// Without --model the relay must still reach the owner, not fail request parsing.
			const file = join(f.sessions, "unassigned.jsonl");
			const relay = spawnSync(join(pkg, "dist/relay/pi-relay"), ["open", socketPath, file], {
				cwd: f.cwd,
				env: {},
				encoding: "utf8",
				timeout: 5000,
			});
			assert.equal(relay.status, 77, relay.stderr);
			assert.match(relay.stderr, /no owner binding for this seat/);
			assert.throws(() => lstatSync(file), { code: "ENOENT" });
		} finally {
			clearTimeout(timer);
			child.kill("SIGTERM");
		}
		assert.deepEqual(await exit, [0, null]);
	},
);

test(
	"two seats: class change or revocation after prepare refuses A at invoke while B still reaches its provider",
	{ timeout: 18_000 },
	async (t) => {
		const f = setup(t, "room-public-1");
		const a = record(f);
		const b = record(f, "beta");
		write(a);
		write(b);
		const { resolveSeatBinding } = await loadSeatAuthority(hostEntry);
		const { planPilotSession } = await importPackage("dist/modes/shared-host/pilot-host.js");
		const { ModelRuntime } = await importPackage("dist/core/model-runtime.js");
		const { createAssistantMessageEventStream } = await importPackage(
			"node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js",
		);
		const { fauxAssistantMessage } = await importPackage("node_modules/@earendil-works/pi-ai/dist/providers/faux.js");
		const reached = [];
		function stream(model) {
			reached.push([model.provider, model.id]);
			const events = createAssistantMessageEventStream();
			const message = {
				...fauxAssistantMessage("local response"),
				model: model.id,
				provider: model.provider,
				api: model.api,
			};
			events.push({ type: "done", reason: "stop", message });
			events.end();
			return events;
		}
		async function seat(assignment) {
			const agentDir = join(f.agentDir, assignment.id);
			mkdirSync(agentDir);
			const env = { PATH: process.env.PATH };
			const runtime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
			});
			const provider = runtime.getProvider(assignment.provider);
			assert.ok(provider);
			runtime.registerNativeProvider({ ...provider, stream, streamSimple: stream });
			const session = await planPilotSession(
				{ sessionFile: assignment.sessionFile, cwd: f.cwd, env, clientId: assignment.id },
				{
					agentDir,
					resolveSeatBinding,
					createModelRuntime: () => runtime,
					assertSeatAvailable() {},
					extensions: "builtin",
					extensionPaths: [],
				},
			).create({ cwd: f.cwd, env, spawnHook: (input) => input });
			t.after(() => session.dispose());
			assert.equal(session.thinkingLevel, assignment.thinking);
			return runtime;
		}
		const runtimeA = await seat(a);
		const runtimeB = await seat(b);
		const request = { messages: [{ role: "user", content: "offline", timestamp: Date.now() }] };
		const invoke = (runtime, assignment, transformHeaders) =>
			runtime.complete(runtime.getModel(assignment.provider, assignment.model), request, {
				apiKey: "offline-test-only",
				transformHeaders,
			});
		const expectB = [b.provider, b.model];
		assert.equal((await invoke(runtimeA, a)).stopReason, "stop");
		assert.equal((await invoke(runtimeB, b)).stopReason, "stop");
		assert.deepEqual(reached.splice(0), [[a.provider, a.model], expectB]);

		const reclassified = await invoke(runtimeA, a, (headers) => {
			persistedRecord(f, { ...a, privacy: "private" });
			return headers;
		});
		assert.equal(reclassified.stopReason, "error");
		assert.match(reclassified.errorMessage, /refused by current owner/);
		assert.deepEqual(reached, []);
		persistedRecord(f, a);

		const preparing = Promise.withResolvers();
		const resume = Promise.withResolvers();
		const waiting = invoke(runtimeA, a, async (headers) => {
			preparing.resolve();
			await resume.promise;
			return headers;
		});
		try {
			const stage = await Promise.race([
				preparing.promise.then(() => "prepared"),
				waiting.then((r) => r.errorMessage),
			]);
			assert.equal(stage, "prepared");
			const revoked = cli(["revoke", hostEntry, a.id]);
			assert.equal(revoked.status, 0, revoked.stderr);
			assert.deepEqual(JSON.parse(revoked.stdout), { id: a.id, revoked: true });
			assert.equal((await invoke(runtimeB, b)).stopReason, "stop");
		} finally {
			resume.resolve();
		}
		const denied = await waiting;
		assert.equal(denied.stopReason, "error");
		assert.match(denied.errorMessage, /refused by current owner/);
		assert.equal(resolveSeatBinding(a), undefined);
		assert.deepEqual(reached, [expectB]);
	},
);
