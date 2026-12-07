import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import xterm from "@xterm/headless";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { SharedSocketServer } from "../../src/modes/shared-host/socket-server.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const RELAY_SOURCE = join(here, "../../relay/pi-relay.c");
const PTY_PANE = join(here, "fixtures/pty-pane.py");

function chatTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map(getMessageText);
}

async function waitUntil(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** A real pty running the relay; its output is parsed by a headless terminal emulator. */
class Pane {
	readonly process: ChildProcessWithoutNullStreams;
	readonly exited: Promise<number>;
	private readonly screen: InstanceType<typeof xterm.Terminal>;

	constructor(relay: string, socketPath: string, grantFile: string, columns = 80, rows = 24) {
		this.screen = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 1000 });
		this.process = spawn("python3", [PTY_PANE, relay, socketPath, grantFile], {
			env: { ...process.env, PANE_COLS: String(columns), PANE_ROWS: String(rows) },
		});
		this.process.stdout.on("data", (data: Buffer) => this.screen.write(data));
		this.exited = new Promise((resolve) => this.process.on("exit", (code) => resolve(code ?? -1)));
	}

	text(): string {
		const buffer = this.screen.buffer.active;
		const lines: string[] = [];
		for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
		return lines.join("\n");
	}

	waitFor(text: string): Promise<void> {
		return waitUntil(() => this.text().includes(text), `pane text ${JSON.stringify(text)}`);
	}

	async type(text: string): Promise<void> {
		this.send({ write: text });
		await new Promise((resolve) => setTimeout(resolve, 50));
		this.send({ write: "\r" });
	}

	resize(columns: number, rows: number): void {
		this.screen.resize(columns, rows);
		this.send({ resize: [columns, rows] });
	}

	kill(): void {
		this.send({ kill: true });
	}

	close(): void {
		if (this.process.exitCode === null) this.process.kill("SIGKILL");
	}

	private send(command: object): void {
		this.process.stdin.write(`${JSON.stringify(command)}\n`);
	}
}

describe("shared host thin client: relays in ptys", () => {
	let relay: string;
	let buildDir: string;
	const cleanups: Array<() => void | Promise<void>> = [];

	beforeAll(() => {
		initTheme("dark");
		buildDir = mkdtempSync(join(tmpdir(), "pi-relay-build-"));
		relay = join(buildDir, "pi-relay");
		execFileSync(process.env.CC ?? "cc", ["-O2", "-o", relay, RELAY_SOURCE]);
	});

	afterAll(() => {
		rmSync(buildDir, { recursive: true, force: true });
	});

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup() {
		// Short path: Unix socket paths are limited to 108 bytes.
		const root = mkdtempSync(join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "pi-thin-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const host = new SharedSessionHost();
		cleanups.push(() => host.close());
		const harnesses = new Map<string, Harness>();
		for (const clientId of ["a", "b"]) {
			const cwd = join(root, `cwd-${clientId}`);
			mkdirSync(cwd);
			await host.register({
				clientId,
				secret: `secret-${clientId}`,
				cwd,
				env: { PATH: process.env.PATH },
				async open(context) {
					const harness = await createHarness({
						cwd: context.cwd,
						sessionManager: SessionManager.create(context.cwd, join(root, "sessions")),
					});
					cleanups.push(() => harness.cleanup());
					harnesses.set(clientId, harness);
					return harness.session;
				},
			});
		}
		const socketPath = join(root, "host.sock");
		const server = await SharedSocketServer.listen({ host, socketPath, grantDir: join(root, "grants") });
		cleanups.push(() => server.close());
		const pane = (grantFile: string, columns?: number, rows?: number) => {
			const opened = new Pane(relay, socketPath, grantFile, columns, rows);
			cleanups.push(() => opened.close());
			return opened;
		};
		const grant = (clientId: string) => server.issueGrant({ clientId, secret: `secret-${clientId}` });
		return { root, server, pane, grant, a: harnesses.get("a")!, b: harnesses.get("b")! };
	}

	it("writes grants as 0600 files, consumes them on attach, and refuses wrong or reused grants", async () => {
		const { root, server, pane, grant, a } = await setup();
		const grantFile = grant("a");
		expect(statSync(grantFile).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(grantFile)).mode & 0o777).toBe(0o700);
		const token = readFileSync(grantFile, "utf8");

		const wrongFile = join(root, "wrong.grant");
		writeFileSync(wrongFile, "0".repeat(64));
		const wrong = pane(wrongFile);
		expect(await wrong.exited).toBe(77);
		expect(wrong.text()).toContain("grant refused");

		const attached = pane(grantFile);
		await attached.waitFor(`shared session ${a.session.sessionId}`);
		expect(existsSync(grantFile)).toBe(false);

		const reusedFile = join(root, "reused.grant");
		writeFileSync(reusedFile, token);
		const reused = pane(reusedFile);
		expect(await reused.exited).toBe(77);
		expect(reused.text()).toContain("grant refused");

		// A valid second grant for an attached client is refused by the host, not by the grant.
		const second = pane(grant("a"));
		expect(await second.exited).toBe(77);
		expect(second.text()).toContain("already attached");
		expect(server.size("a")).toEqual({ columns: 80, rows: 24 });
	});

	it("drives two panes on one host with independent prompts", async () => {
		const { pane, grant, a, b } = await setup();
		const paneA = pane(grant("a"));
		const paneB = pane(grant("b"));
		await paneA.waitFor(`shared session ${a.session.sessionId}`);
		await paneB.waitFor(`shared session ${b.session.sessionId}`);

		a.setResponses([fauxAssistantMessage("answer for a")]);
		b.setResponses([fauxAssistantMessage("answer for b")]);
		await paneA.type("question from a");
		await paneA.waitFor("answer for a");
		await paneB.type("question from b");
		await paneB.waitFor("answer for b");

		expect(paneA.text()).toContain("question from a");
		expect(paneA.text()).not.toContain("question from b");
		expect(paneA.text()).not.toContain("answer for b");
		expect(paneB.text()).not.toContain("question from a");
		expect(paneB.text()).not.toContain("answer for a");
		expect(chatTexts(a)).toEqual(["question from a", "answer for a"]);
		expect(chatTexts(b)).toEqual(["question from b", "answer for b"]);
	});

	it("carries a pane resize to the host and redraws at the new width", async () => {
		const { server, pane, grant, a } = await setup();
		const paneA = pane(grant("a"), 60, 20);
		await paneA.waitFor(`shared session ${a.session.sessionId}`);
		expect(server.size("a")).toEqual({ columns: 60, rows: 20 });
		const widest = () =>
			Math.max(
				...paneA
					.text()
					.split("\n")
					.map((line) => line.length),
			);
		expect(widest()).toBeLessThanOrEqual(60);

		paneA.resize(100, 30);
		await waitUntil(() => server.size("a")?.columns === 100 && server.size("a")?.rows === 30, "host size 100x30");
		await waitUntil(() => widest() > 60, "a redraw wider than 60 columns");
	});

	it("keeps the session alive when the relay is killed and shows the missed output on reattach", async () => {
		const { server, pane, grant, a } = await setup();
		const sessionId = a.session.sessionId;
		let reached!: () => void;
		const reachedProvider = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		a.setResponses([
			fauxAssistantMessage("first answer"),
			async () => {
				reached();
				await gate;
				return fauxAssistantMessage("written while detached");
			},
		]);

		const first = pane(grant("a"));
		await first.waitFor(`shared session ${sessionId}`);
		await first.type("first question");
		await first.waitFor("first answer");
		await first.type("second question");
		await reachedProvider;

		first.kill();
		expect(await first.exited).toBe(128 + 9);
		await waitUntil(() => server.size("a") === undefined, "host detach after relay kill");

		release();
		await waitUntil(
			() => a.session.messages.some((message) => getMessageText(message) === "written while detached"),
			"the turn to finish without a pane",
		);

		const second = pane(grant("a"));
		await second.waitFor("written while detached");
		const screen = second.text();
		expect(screen).toContain(`shared session ${sessionId}`);
		for (const text of ["first question", "first answer", "second question", "written while detached"]) {
			expect(screen).toContain(text);
		}
	});
});
