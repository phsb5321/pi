import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { harnessClient, paneSuite, startPaneHost, waitUntil } from "./fixtures/relay-pane.ts";
import { getMessageText, type Harness } from "./harness.ts";

describe("shared host thin client: relays in ptys", () => {
	const { relay, cleanups } = paneSuite("pi-relay-build-");

	const clients = ["a", "b"].map((clientId) => harnessClient({ clientId }));

	async function setup() {
		const host = await startPaneHost<Harness>({ relay, clients, cleanups });
		return { ...host, a: host.values.get("a")!, b: host.values.get("b")! };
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
		expect(await wrong.exited).toBe(0);
		expect(wrong.text()).toContain("grant refused");

		const attached = pane(grantFile);
		await attached.waitFor(`shared session ${a.session.sessionId}`);
		expect(existsSync(grantFile)).toBe(false);

		const reusedFile = join(root, "reused.grant");
		writeFileSync(reusedFile, token);
		const reused = pane(reusedFile);
		expect(await reused.exited).toBe(0);
		expect(reused.text()).toContain("grant refused");

		// A valid second grant for an attached client is refused by the host, not by the grant.
		const second = pane(grant("a"));
		expect(await second.exited).toBe(0);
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

function chatTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map(getMessageText);
}
