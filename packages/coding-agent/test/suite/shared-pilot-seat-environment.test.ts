/**
 * A hosted seat must get what a standalone pi gets in the same directory with the same environment: its
 * tools, key commands, MCP servers, output files and launcher flags. The host's own environment and
 * directory must not reach it. Real pilot plan and session, faux provider, no host process or socket.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getApiProvider, registerApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import type { StdioTransport } from "@earendil-works/pi-mcp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { type ScopedConfigValueOptions, seatConfigScope } from "../../src/core/resolve-config-value.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { createDefaultTransport } from "../../src/extensions/mcp/runtime.ts";
import { type PilotPlanDependencies, planPilotSession } from "../../src/modes/shared-host/pilot-host.ts";

vi.setConfig({ testTimeout: 60_000 });

const PATH = process.env.PATH ?? "/usr/bin:/bin";

/** An extension that replaces `bash`, as the fleet's bounded bash does, but keeps pi's own implementation. */
const OWN_BASH = `
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
export default (pi) => pi.registerTool({ ...createBashToolDefinition(process.cwd()), label: "bounded bash" });
`;

describe("shared pilot seat environment", () => {
	let root: string;
	const sessions: AgentSession[] = [];

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pi-seat-env-")));
		vi.stubEnv("SEAT_NAME", "host");
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) session.dispose();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	/** Opens one seat through the real plan. `scopes` receives what the host resolves the seat's keys with. */
	async function openSeat(name: string, options: { env?: Record<string, string>; extensions?: string[] } = {}) {
		const agentDir = join(root, "agent");
		const cwd = join(root, name);
		const scratch = join(root, `${name}-scratch`);
		for (const dir of [agentDir, cwd, scratch, join(root, "sessions")]) mkdirSync(dir, { recursive: true });
		const scopes: ScopedConfigValueOptions[] = [];
		const deps: PilotPlanDependencies = {
			agentDir,
			createModelRuntime: async (configScope) => {
				scopes.push(configScope);
				const runtime = await ModelRuntime.create({
					configScope,
					authPath: join(agentDir, "auth.json"),
					modelsPath: join(agentDir, "models.json"),
				});
				const faux = registerFauxProvider({ models: [{ id: "echo" }] });
				const inner = getApiProvider(faux.api);
				if (!inner) throw new Error("The faux api is not registered");
				registerApiProvider(inner, "pilot-seat-environment");
				runtime.registerProvider("faux", {
					baseUrl: faux.models[0].baseUrl,
					// A key command like the fleet's privacy gate: it answers for the directory and environment it runs in.
					apiKey: '!echo "$SEAT_NAME in $(pwd)"',
					api: faux.api,
					models: faux.models,
				});
				return runtime;
			},
			resolveSeatBinding: () => ({ provider: "faux", model: "echo", authorize: () => true }),
			assertSeatAvailable: () => {},
			extensions: "launcher",
			extensionPaths: options.extensions ?? [],
		};
		const env = { PATH, HOME: root, SEAT_NAME: name, TMPDIR: scratch, ...options.env };
		const sessionFile = join(root, "sessions", `2026-12-21T00-00-00-000Z_${name}.jsonl`);
		const plan = planPilotSession({ sessionFile, cwd, env, clientId: name }, deps);
		const session = await plan.create({
			clientId: name,
			cwd,
			env,
			spawnHook: (spawn) => spawn,
			requestUI: () => Promise.reject(new Error("no pane is attached")),
		});
		sessions.push(session);
		return { session, cwd, scratch, scopes, env };
	}

	async function run(session: AgentSession, tool: string, args: object): Promise<string> {
		const found = session.agent.state.tools.find((candidate) => candidate.name === tool);
		if (!found) throw new Error(`No active tool ${tool}`);
		const result = await found.execute("call", args);
		return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
	}

	it("runs bash and ! commands in the seat's environment, for two seats at once", async () => {
		const seats = await Promise.all(["one", "two"].map((name) => openSeat(name)));
		const command = 'echo "$SEAT_NAME" > "$TMPDIR/who"; sleep 0.3; echo "$(cat "$TMPDIR/who") $(pwd) $TMPDIR"';
		const outputs = await Promise.all(seats.map(({ session }) => run(session, "bash", { command })));
		const typed = await Promise.all(seats.map(({ session }) => session.executeBash('echo "$SEAT_NAME $TMPDIR"')));
		for (const [index, name] of ["one", "two"].entries()) {
			expect(outputs[index].trim()).toBe(`${name} ${seats[index].cwd} ${seats[index].scratch}`);
			expect(typed[index].output.trim()).toBe(`${name} ${seats[index].scratch}`);
		}
	});

	it("keeps an extension's bash, and that bash gets the seat's environment too", async () => {
		const extension = join(root, "own-bash.ts");
		writeFileSync(extension, OWN_BASH);
		const { session } = await openSeat("one", { extensions: [extension] });
		expect(session.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo.path).toBe(extension);
		expect((await run(session, "bash", { command: "echo $SEAT_NAME" })).trim()).toBe("one");
	});

	it("writes long output to the seat's own TMPDIR", async () => {
		const { session, scratch } = await openSeat("one");
		const text = await run(session, "bash", { command: "seq 1 30000" });
		const file = /Full output: (\S+?)\]?$/m.exec(text)?.[1] ?? "";
		expect(dirname(file)).toBe(scratch);
		expect(readFileSync(file, "utf8")).toContain("\n30000\n");
		expect(dirname((await session.executeBash("seq 1 30000")).fullOutputPath ?? "")).toBe(scratch);
	});

	it("resolves key commands in the seat's directory and environment", async () => {
		const { session, cwd, scopes, env } = await openSeat("private");
		expect(scopes).toEqual([seatConfigScope(cwd, env)]);
		const { modelRegistry } = session.extensionRunner.createContext();
		expect(await modelRegistry.getApiKeyForProvider("faux")).toBe(`private in ${cwd}`);
	});

	it("loads the built-in extensions, so a seat has codemode and its MCP servers", async () => {
		mkdirSync(join(root, "agent"), { recursive: true });
		const server = { command: process.execPath, args: ["-e", ""], lazy: true };
		writeFileSync(join(root, "agent", "mcp.json"), JSON.stringify({ mcpServers: { probe: server } }));
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		const { session } = await openSeat("one");
		expect(session.getActiveToolNames()).toContain("codemode");
		expect(session.getCommands().map((command) => command.name)).toContain("mcp");
	});

	it("starts a stdio MCP server with the seat's environment only", () => {
		const entry = {
			name: "probe",
			source: "mcp.json",
			scope: "global" as const,
			config: { command: "probe", env: { WHO: "$SEAT_NAME", WHERE: "!pwd" } },
		};
		const seatEnv = { PATH, SEAT_NAME: "one" };
		const hosted = createDefaultTransport(entry, root, undefined, seatEnv) as StdioTransport;
		expect(hosted.options).toMatchObject({ inheritEnv: false, env: { ...seatEnv, WHO: "one", WHERE: root } });
		expect(Object.keys(hosted.options.env ?? {}).sort()).toEqual(["PATH", "SEAT_NAME", "WHERE", "WHO"]);
		// A standalone pi keeps passing its own environment on.
		const standalone = createDefaultTransport(entry, root, undefined) as StdioTransport;
		expect(standalone.options.env).toEqual({ ...process.env, WHO: "host", WHERE: process.cwd() });
	});

	it("does not trust a project that nobody decided on", async () => {
		mkdirSync(join(root, "one", ".pi"), { recursive: true });
		writeFileSync(join(root, "one", ".pi", "settings.json"), "{}");
		const undecided = await openSeat("one");
		expect(undecided.session.settingsManager.isProjectTrusted()).toBe(false);
		new ProjectTrustStore(join(root, "agent")).set(undecided.cwd, true);
		undecided.session.dispose();
		const trusted = await openSeat("one");
		expect(trusted.session.settingsManager.isProjectTrusted()).toBe(true);
	});

	it("applies the launcher's flags from PI_SEAT_ARGS and refuses a malformed value", async () => {
		const skills = ["alpha", "beta"].map((name) => {
			const dir = join(root, "skills", name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: skill ${name}\n---\n`);
			return dir;
		});
		const args = [
			"--no-skills",
			"--skill",
			skills[0],
			"--append-system-prompt",
			"ROLE TEXT",
			"--exclude-tools",
			"write",
		];
		// The model and the extensions are not the pane's to choose.
		args.push("--model", "other/model", "--extension", join(root, "missing.ts"));
		const { session } = await openSeat("one", { env: { PI_SEAT_ARGS: JSON.stringify(args) } });
		expect(session.resourceLoader.getSkills().skills.map((skill) => skill.name)).toEqual(["alpha"]);
		expect(session.systemPrompt).toContain("ROLE TEXT");
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["bash", "read", "edit"]));
		expect(session.getActiveToolNames()).not.toContain("write");
		expect(session.model?.provider).toBe("faux");
		await expect(openSeat("two", { env: { PI_SEAT_ARGS: '{"skill":"x"}' } })).rejects.toThrow(
			"PI_SEAT_ARGS must be a JSON array of strings",
		);
		expect(existsSync(join(root, "sessions", "2026-12-21T00-00-00-000Z_two.jsonl"))).toBe(false);
	});
});
