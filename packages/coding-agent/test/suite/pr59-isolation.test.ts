import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SharedSessionHost } from "../../src/core/shared-session-host.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const grants = {
	a: { clientId: "a", secret: "synthetic-grant-a" },
	b: { clientId: "b", secret: "synthetic-grant-b" },
};

describe("PR59 independent isolation checks with the faux provider", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		try {
			while (cleanups.length > 0) await cleanups.pop()?.();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	async function setup() {
		const root = mkdtempSync(join(tmpdir(), "pr59-isolation-"));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const host = new SharedSessionHost();
		const clients = new Map<string, Harness>();
		const envs = new Map<string, Record<string, string>>();
		for (const grant of Object.values(grants)) {
			const cwd = join(root, grant.clientId);
			mkdirSync(cwd);
			const env = { PI_TEST_CLIENT: grant.clientId };
			envs.set(grant.clientId, env);
			await host.register({
				...grant,
				cwd,
				env,
				async open(context) {
					const harness = await createHarness({
						cwd: context.cwd,
						tools: [createBashTool(context.cwd, { spawnHook: context.spawnHook })],
						sessionManager: SessionManager.create(context.cwd, join(root, "sessions")),
					});
					cleanups.push(harness.cleanup);
					clients.set(grant.clientId, harness);
					return harness.session;
				},
			});
		}
		cleanups.push(() => host.close());
		return { host, a: clients.get("a")!, b: clients.get("b")!, envs };
	}

	it("rejects swapped grants and an old handle without disturbing the valid attachment", async () => {
		const { host, a, b } = await setup();
		const first = host.attach(grants.a);
		expect(() => host.attach({ clientId: "a", secret: grants.b.secret })).toThrow("identity refused");
		expect(() => host.attach(grants.a)).toThrow("already attached");
		first.detach();
		const next = host.attach(grants.a);
		const other = host.attach(grants.b);
		first.detach();
		await expect(first.prompt("should not run")).rejects.toThrow("detached");
		expect(() => first.subscribe(() => {})).toThrow("detached");
		expect(() => host.attach(grants.a)).toThrow("already attached");

		a.setResponses([fauxAssistantMessage("synthetic A")]);
		await next.prompt("prompt A");
		expect(JSON.stringify(a.session.messages)).toContain("synthetic A");
		expect(other.missed).toEqual([]);
		expect(b.session.messages).toEqual([]);
	});

	it("keeps a detached cursor at the last entry seen by that handle", async () => {
		const { host, a } = await setup();
		const first = host.attach(grants.a);
		a.setResponses([fauxAssistantMessage("first reply")]);
		await first.prompt("first prompt");
		const atDetach = first.detach();
		const next = host.attach(grants.a, { after: atDetach });
		a.setResponses([fauxAssistantMessage("second reply")]);
		await next.prompt("second prompt");
		expect(next.cursor()).not.toBe(atDetach);
		expect(first.cursor()).toBe(atDetach);
		expect(first.detach()).toBe(atDetach);
	});

	it("does not lose a faux reply completed after attach but before subscribe", async () => {
		const { host, a } = await setup();
		const first = host.attach(grants.a);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		a.setResponses([
			async () => {
				reached.resolve();
				await release.promise;
				return fauxAssistantMessage("reply between attach and subscribe");
			},
		]);
		const running = first.prompt("synthetic pending turn");
		let next: ReturnType<typeof host.attach>;
		try {
			await reached.promise;
			next = host.attach(grants.a, { after: first.detach() });
		} finally {
			release.resolve();
			await running;
		}
		const events: AgentSessionEvent[] = [];
		next.subscribe((event) => events.push(event));
		expect(JSON.stringify(a.session.messages)).toContain("reply between attach and subscribe");
		expect(JSON.stringify([next.missed, events])).toContain("reply between attach and subscribe");
	});

	it("does not let a replay view modify host-owned transcript entries", async () => {
		const { host, a } = await setup();
		const first = host.attach(grants.a);
		a.setResponses([fauxAssistantMessage("immutable reply")]);
		await first.prompt("synthetic turn");
		first.detach();
		const next = host.attach(grants.a);
		const message = next.missed.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!message || message.type !== "message" || message.message.role !== "assistant") {
			throw new Error("expected one synthetic assistant entry");
		}
		const part = message.message.content.find((block) => block.type === "text");
		if (!part) throw new Error("expected synthetic text block");
		Reflect.set(part, "text", "local presentation edit");
		next.detach();
		const verify = host.attach(grants.a);
		expect(JSON.stringify(verify.missed)).toContain("immutable reply");
		expect(JSON.stringify(verify.missed)).not.toContain("local presentation edit");
	});

	it("keeps concurrent Bash probes on their original snapshots even when callers mutate inputs", async () => {
		vi.stubEnv("PI_TEST_HOST_ONLY", "synthetic-host-only");
		const { host, a, b, envs } = await setup();
		envs.get("a")!.PI_TEST_CLIENT = "changed-after-register";
		envs.get("b")!.PI_TEST_CLIENT = "changed-after-register";
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template literal
		const command = 'printf "%s|%s" "$PI_TEST_CLIENT" "${PI_TEST_HOST_ONLY-unset}"';
		for (const harness of [a, b]) {
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
		}
		await Promise.all([host.attach(grants.a).prompt("probe A"), host.attach(grants.b).prompt("probe B")]);
		expect(getMessageText(getToolResult(a, "bash")).trim()).toBe("a|unset");
		expect(getMessageText(getToolResult(b, "bash")).trim()).toBe("b|unset");
	});
});
