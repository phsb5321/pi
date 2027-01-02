import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

async function resumeBranch(sessionFile: string, leafId: string | null, cwd: string, agentDir: string) {
	const sm = SessionManager.open(sessionFile, join(agentDir, "sessions"));
	if (leafId !== null) sm.branch(leafId);
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: getModel("anthropic", "claude-sonnet-4-6")!,
		sessionManager: sm,
		settingsManager: SettingsManager.inMemory({ defaultThinkingLevel: "high" }),
		noTools: "all",
	});
	const level = session.thinkingLevel;
	session.dispose();
	return level;
}

describe("branch thinking level vs ambient default on resume", () => {
	let sandbox: string;

	beforeEach(() => {
		sandbox = join(
			process.env.TMPDIR || "/tmp",
			`pi-branch-effort-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		mkdirSync(join(sandbox, "project"), { recursive: true });
		mkdirSync(join(sandbox, "agent"), { recursive: true });
		writeFileSync(join(sandbox, "agent/settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
	});

	afterEach(() => {
		rmSync(sandbox, { recursive: true, force: true });
	});

	it("prefers explicit thinking_level_change on message-less branches over ambient default", async () => {
		const cwd = join(sandbox, "project");
		const agentDir = join(sandbox, "agent");
		const sm = SessionManager.create(cwd, join(agentDir, "sessions"));
		const rootId = sm.appendCustomEntry("marker") as string;
		sm.branch(rootId);
		sm.appendThinkingLevelChange("low");
		const effortLeaf = sm.getLeafId()!;
		const file = sm.getSessionFile()!;

		sm.branch(rootId);
		sm.appendMessage({ role: "user", content: "branch two", timestamp: 1 });
		const siblingLeaf = sm.getLeafId()!;

		expect(await resumeBranch(file, effortLeaf, cwd, agentDir)).toBe("low");
		expect(await resumeBranch(file, siblingLeaf, cwd, agentDir)).toBe("high");
	});
});
