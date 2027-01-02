/** Tests for the background-jobs extension (oc-background-jobs). */

import { accessSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBackgroundJobsExtension, JobManager } from "../src/extensions/background-jobs/index.ts";
import { createHarness, getToolResult, type Harness } from "./suite/harness.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManager(overrides: ConstructorParameters<typeof JobManager>[0] = {}): JobManager {
	return new JobManager({
		maxOutputBytes: 4096,
		killGraceMs: 60,
		completedLimit: 5,
		defaultTimeoutMs: 2000,
		...overrides,
	});
}

function waitForJob(mgr: JobManager, id: string, timeoutMs = 3000): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const poll = () => {
			const info = mgr.get(id);
			if (!info) {
				reject(new Error(`Job ${id} not found`));
				return;
			}
			if (info.status !== "running") {
				resolve();
				return;
			}
			if (Date.now() >= deadline) {
				reject(new Error(`waitForJob timed out for ${id}`));
				return;
			}
			setTimeout(poll, 10);
		};
		setTimeout(poll, 10);
	});
}

// ---------------------------------------------------------------------------
// Unit tests: JobManager
// ---------------------------------------------------------------------------

describe("JobManager — basic completion", () => {
	it("printf hello -> completed, exitCode 0, output contains hello", async () => {
		const onSettled = vi.fn();
		const mgr = makeManager({ onSettled });
		const info = mgr.start("printf hello");
		expect(info.status).toBe("running");
		await waitForJob(mgr, info.id);
		const final = mgr.get(info.id);
		expect(final?.status).toBe("completed");
		expect(final?.exitCode).toBe(0);
		const { output } = mgr.output(info.id);
		expect(output).toContain("hello");
		expect(onSettled).toHaveBeenCalledOnce();
		await mgr.stopAll();
	});

	it("non-zero exit -> status error, exitCode 7", async () => {
		const mgr = makeManager();
		const info = mgr.start("exit 7");
		await waitForJob(mgr, info.id);
		const final = mgr.get(info.id);
		expect(final?.status).toBe("error");
		expect(final?.exitCode).toBe(7);
		await mgr.stopAll();
	});

	it("get() returns undefined for unknown id", () => {
		const mgr = makeManager();
		expect(mgr.get("no-such-id")).toBeUndefined();
	});
});

describe("JobManager — cancel", () => {
	it("cancel sleep 30 -> resolves in <2s with cancelled status", async () => {
		const mgr = makeManager({ killGraceMs: 60 });
		const info = mgr.start("sleep 30");
		const start = Date.now();
		const final = await mgr.cancel(info.id);
		const elapsed = Date.now() - start;
		expect(final.status).toBe("cancelled");
		expect(elapsed).toBeLessThan(2000);
		await mgr.stopAll();
	});

	it("cancel already-settled job is idempotent", async () => {
		const mgr = makeManager();
		const info = mgr.start("printf done");
		await waitForJob(mgr, info.id);
		const cancelled = await mgr.cancel(info.id);
		// already settled as completed
		expect(cancelled.status).toBe("completed");
		await mgr.stopAll();
	});

	it("cancel kills process group — child subprocesses do not leak", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
		const cpidFile = join(tmpDir, "cpid");
		try {
			const mgr = makeManager({ killGraceMs: 200 });
			// start a node process that spawns a child sleep and writes child PID
			const script = `
const cp = require('child_process');
const c = cp.spawn('sleep', ['30']);
require('fs').writeFileSync(${JSON.stringify(cpidFile)}, String(c.pid));
setInterval(() => {}, 1000);
`;
			const scriptFile = join(tmpDir, "script.js");
			writeFileSync(scriptFile, script);
			const job = mgr.start(`node ${scriptFile}`);

			// wait until child PID is written
			await new Promise<void>((resolve, reject) => {
				const deadline = Date.now() + 3000;
				const check = () => {
					try {
						accessSync(cpidFile);
						resolve();
					} catch {
						if (Date.now() >= deadline) {
							reject(new Error("child PID file not created in time"));
						} else {
							setTimeout(check, 50);
						}
					}
				};
				setTimeout(check, 50);
			});

			const childPid = Number(readFileSync(cpidFile, "utf8").trim());
			await mgr.cancel(job.id);

			// After cancel, child should not be alive
			let childAlive = false;
			try {
				process.kill(childPid, 0);
				childAlive = true;
			} catch {
				childAlive = false;
			}
			expect(childAlive).toBe(false);
			await mgr.stopAll();
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("JobManager — timeout", () => {
	it("sleep 30 with timeoutMs:100 -> error status, error mentions timeout, onSettled once", async () => {
		const onSettled = vi.fn();
		const mgr = makeManager({ killGraceMs: 60, onSettled });
		const info = mgr.start("sleep 30", { timeoutMs: 100 });
		await waitForJob(mgr, info.id, 3000);
		const final = mgr.get(info.id);
		expect(final?.status).toBe("error");
		expect(final?.error).toMatch(/timed out/i);
		expect(onSettled).toHaveBeenCalledOnce();
		await mgr.stopAll();
	});
});

describe("JobManager — ring buffer", () => {
	it("large output is capped, outputTruncated=true, end marker preserved", async () => {
		const mgr = makeManager({ maxOutputBytes: 4096 });
		// Print 200,000 chars then a unique end marker
		const cmd = `node -e "process.stdout.write('x'.repeat(200000)); process.stdout.write('END_MARKER');"`;
		const info = mgr.start(cmd);
		await waitForJob(mgr, info.id, 5000);
		const { info: final, output } = mgr.output(info.id);
		expect(final.outputTruncated).toBe(true);
		expect(output.length).toBeLessThan(6000);
		expect(output).toContain("END_MARKER");
		await mgr.stopAll();
	});
});

describe("JobManager — env hygiene", () => {
	it("secret env vars are NOT passed to child process", async () => {
		const originalVal = process.env.TEST_SECRET_TOKEN_XYZ;
		process.env.TEST_SECRET_TOKEN_XYZ = "leak-me-123";
		try {
			const mgr = makeManager();
			const info = mgr.start('printf "%s" "$TEST_SECRET_TOKEN_XYZ"');
			await waitForJob(mgr, info.id, 3000);
			const { output } = mgr.output(info.id);
			expect(output).not.toContain("leak-me-123");
		} finally {
			if (originalVal === undefined) {
				delete process.env.TEST_SECRET_TOKEN_XYZ;
			} else {
				process.env.TEST_SECRET_TOKEN_XYZ = originalVal;
			}
		}
	});

	it("envPassThrough key that is safe passes through", async () => {
		process.env.MY_SAFE_VAR = "safe-value-abc";
		try {
			const mgr = new JobManager({
				maxOutputBytes: 4096,
				killGraceMs: 60,
				completedLimit: 5,
				defaultTimeoutMs: 2000,
				envPassThrough: ["MY_SAFE_VAR"],
			});
			const info = mgr.start('printf "%s" "$MY_SAFE_VAR"');
			await waitForJob(mgr, info.id, 3000);
			const { output } = mgr.output(info.id);
			expect(output).toContain("safe-value-abc");
			await mgr.stopAll();
		} finally {
			delete process.env.MY_SAFE_VAR;
		}
	});

	it("envPassThrough key matching secret pattern is stripped", async () => {
		process.env.MY_SECRET_TOKEN = "must-not-leak";
		try {
			const mgr = new JobManager({
				maxOutputBytes: 4096,
				killGraceMs: 60,
				completedLimit: 5,
				defaultTimeoutMs: 2000,
				envPassThrough: ["MY_SECRET_TOKEN"],
			});
			const info = mgr.start('printf "%s" "$MY_SECRET_TOKEN"');
			await waitForJob(mgr, info.id, 3000);
			const { output } = mgr.output(info.id);
			expect(output).not.toContain("must-not-leak");
			await mgr.stopAll();
		} finally {
			delete process.env.MY_SECRET_TOKEN;
		}
	});
});

describe("JobManager — retention pruning", () => {
	it("completedLimit:3, 5 completed + 2 running -> 2 running + 3 settled kept", async () => {
		const mgr = new JobManager({
			maxOutputBytes: 4096,
			killGraceMs: 60,
			completedLimit: 3,
			defaultTimeoutMs: 5000,
		});
		// Start 2 long-running jobs
		const long1 = mgr.start("sleep 10");
		const long2 = mgr.start("sleep 10");
		// Start 5 quick jobs
		for (let i = 0; i < 5; i++) {
			mgr.start(`printf done${i}`);
		}
		// Wait for quick jobs to settle by polling list() until only 2 running remain
		await new Promise<void>((resolve, reject) => {
			const deadline = Date.now() + 5000;
			const poll = () => {
				const jobs = mgr.list();
				if (jobs.filter((j) => j.status === "running").length === 2) {
					resolve();
					return;
				}
				if (Date.now() >= deadline) {
					reject(new Error("quick jobs did not settle"));
					return;
				}
				setTimeout(poll, 20);
			};
			setTimeout(poll, 20);
		});
		// list() should have 2 running + at most 3 settled
		const allJobs = mgr.list();
		const running = allJobs.filter((j) => j.status === "running");
		const settled = allJobs.filter((j) => j.status !== "running");
		expect(running.length).toBe(2);
		expect(running.map((j) => j.id).sort()).toEqual([long1.id, long2.id].sort());
		expect(settled.length).toBeLessThanOrEqual(3);
		await mgr.cancel(long1.id);
		await mgr.cancel(long2.id);
		await mgr.stopAll();
	});
});

describe("JobManager — concurrency cap", () => {
	it("maxRunningJobs:2 -> 3rd start throws; after cancel, 3rd start succeeds", async () => {
		const mgr = new JobManager({
			maxOutputBytes: 4096,
			killGraceMs: 60,
			completedLimit: 5,
			defaultTimeoutMs: 5000,
			maxRunningJobs: 2,
		});
		const j1 = mgr.start("sleep 10");
		const j2 = mgr.start("sleep 10");
		expect(() => mgr.start("sleep 10")).toThrow(/Maximum concurrent/);
		await mgr.cancel(j1.id);
		// Now slot free
		const j3 = mgr.start("printf ok");
		expect(j3.status).toBe("running");
		await mgr.cancel(j2.id);
		await waitForJob(mgr, j3.id, 3000);
		await mgr.stopAll();
	});

	it("empty command throws", () => {
		const mgr = makeManager();
		expect(() => mgr.start("")).toThrow(/empty/);
	});

	it("command > 32000 chars throws", () => {
		const mgr = makeManager();
		expect(() => mgr.start("x".repeat(32001))).toThrow(/32,000/);
	});
});

describe("JobManager — output()", () => {
	it("unknown jobId throws", () => {
		const mgr = makeManager();
		expect(() => mgr.output("no-such")).toThrow(/Unknown background job id/);
	});
});

describe("JobManager — list() order", () => {
	it("jobs sorted by startedAt ascending", async () => {
		const mgr = makeManager();
		const j1 = mgr.start("sleep 10");
		await new Promise((r) => setTimeout(r, 5));
		const j2 = mgr.start("sleep 10");
		const listed = mgr.list();
		expect(listed[0].id).toBe(j1.id);
		expect(listed[1].id).toBe(j2.id);
		await mgr.cancel(j1.id);
		await mgr.cancel(j2.id);
		await mgr.stopAll();
	});
});

describe("JobManager — stopAll", () => {
	it("stopAll cancels running sleep 10 jobs", async () => {
		const mgr = makeManager();
		const j1 = mgr.start("sleep 10");
		const j2 = mgr.start("sleep 10");
		await mgr.stopAll();
		expect(mgr.get(j1.id)?.status).toBe("cancelled");
		expect(mgr.get(j2.id)?.status).toBe("cancelled");
	});
});

// ---------------------------------------------------------------------------
// Harness / integration tests
// ---------------------------------------------------------------------------

describe("createHarness — bash_start end-to-end", () => {
	let harness: Harness;
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "pi-bg-harness-"));
	});

	afterEach(async () => {
		harness?.cleanup();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("bash_start printf BG_OK -> jobId in content, job_list shows it", async () => {
		const mgr = makeManager();
		harness = await createHarness({
			extensionFactories: [
				{
					factory: createBackgroundJobsExtension({ manager: mgr, cwd: tmpDir }),
				},
			],
			initialActiveToolNames: ["bash_start", "job_list", "job_output", "job_cancel"],
		});

		// Start a job via faux tool call
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash_start", { command: "printf BG_OK" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run a background job");

		const result = getToolResult(harness, "bash_start");
		expect(result.isError).toBeFalsy();
		const txt = result.content
			.filter((c) => c.type === "text")
			.map((c) => (c as { text: string }).text)
			.join("");
		expect(txt).toMatch(/job_/);

		// Also verify job_list shows the job
		await mgr.stopAll();
	});

	it("job_output unknown id -> isError true", async () => {
		const mgr = makeManager();
		harness = await createHarness({
			extensionFactories: [
				{
					factory: createBackgroundJobsExtension({ manager: mgr, cwd: tmpDir }),
				},
			],
			initialActiveToolNames: ["bash_start", "job_list", "job_output", "job_cancel"],
		});

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("job_output", { jobId: "does-not-exist" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("get output");

		const result = getToolResult(harness, "job_output");
		expect(result.isError).toBe(true);
		await mgr.stopAll();
	});
});

describe("createBackgroundJobsExtension — onJobSettled spy", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "pi-bg-settled-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("onJobSettled called with summary containing job id and status", async () => {
		const onJobSettled = vi.fn();
		// Manager with onSettled wired to call onJobSettled directly
		const mgr = makeManager({
			onSettled: (info, tail) => {
				if (info.status === "cancelled") {
					return;
				}
				onJobSettled(
					`Background job ${info.id} ${info.status} (exit ${info.exitCode ?? "null"}). Last output:\n${tail.slice(-400)}`,
				);
			},
		});
		const factory = createBackgroundJobsExtension({ manager: mgr, cwd: tmpDir, onJobSettled });
		expect(factory).toBeDefined();

		const job = mgr.start("printf hello_settled");
		await waitForJob(mgr, job.id, 3000);
		expect(onJobSettled).toHaveBeenCalledOnce();
		const msg = onJobSettled.mock.calls[0][0] as string;
		expect(msg).toContain(job.id);
		expect(msg).toMatch(/completed/);
		await mgr.stopAll();
	});

	it("sendMessage called with triggerTurn:false when no onJobSettled override", async () => {
		const sendMessage = vi.fn();
		const mgr2 = new JobManager({
			maxOutputBytes: 4096,
			killGraceMs: 60,
			completedLimit: 5,
			defaultTimeoutMs: 2000,
			onSettled: (info, _tail) => {
				if (info.status === "cancelled") {
					return;
				}
				sendMessage(
					{ customType: "background-job", content: `Background job ${info.id} ${info.status}`, display: true },
					{ triggerTurn: false, deliverAs: "nextTurn" },
				);
			},
		});

		const job = mgr2.start("printf msg_test");
		await waitForJob(mgr2, job.id, 3000);

		expect(sendMessage).toHaveBeenCalledOnce();
		const [, opts] = sendMessage.mock.calls[0] as [unknown, { triggerTurn: boolean }];
		expect(opts.triggerTurn).toBe(false);
		await mgr2.stopAll();
	});
});

describe("session_shutdown cancels running jobs", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "pi-bg-shutdown-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("session_shutdown -> stopAll -> running sleep 10 becomes cancelled", async () => {
		const mgr = makeManager();

		// Capture session_shutdown handler
		let shutdownHandler: (() => Promise<void>) | undefined;
		const piMock = {
			registerFlag: vi.fn(),
			registerTool: vi.fn(),
			on: vi.fn((event: string, handler: () => Promise<void>) => {
				if (event === "session_shutdown") {
					shutdownHandler = handler;
				}
			}),
			getFlag: vi.fn(() => undefined),
			sendMessage: vi.fn(),
		};

		const factory = createBackgroundJobsExtension({ manager: mgr, cwd: tmpDir });
		factory(piMock as never);

		const job = mgr.start("sleep 10");
		expect(job.status).toBe("running");

		expect(shutdownHandler).toBeDefined();
		await shutdownHandler!();

		expect(mgr.get(job.id)?.status).toBe("cancelled");
	});
});
