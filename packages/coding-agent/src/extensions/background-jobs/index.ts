/** Background shell job tools: bash_start, job_list, job_output, job_cancel. */

import type { TextContent } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { type JobInfo, JobManager } from "./manager.ts";

export type { JobInfo, JobManagerOptions } from "./manager.ts";
export { JobManager } from "./manager.ts";

export interface BackgroundJobsExtensionOptions {
	manager?: JobManager;
	cwd?: string;
	onJobSettled?: (message: string) => void;
}

const BashStartParams = Type.Object({
	command: Type.String({ description: "Shell command to run in the background" }),
	timeoutMs: Type.Optional(Type.Number({ description: "Timeout in milliseconds (default 600000)" })),
});
type BashStartParams = Static<typeof BashStartParams>;

const JobListParams = Type.Object({
	includeCompleted: Type.Optional(
		Type.Boolean({ description: "Include completed/error/cancelled jobs (default false)" }),
	),
});
type JobListParams = Static<typeof JobListParams>;

const JobOutputParams = Type.Object({
	jobId: Type.String({ description: "Job ID returned by bash_start" }),
	maxChars: Type.Optional(Type.Number({ description: "Max output chars to return (default 8000)" })),
});
type JobOutputParams = Static<typeof JobOutputParams>;

const JobCancelParams = Type.Object({
	jobId: Type.String({ description: "Job ID to cancel" }),
});
type JobCancelParams = Static<typeof JobCancelParams>;

function text(t: string): TextContent {
	return { type: "text", text: t };
}

function jobSummaryLine(info: JobInfo, outputTail: string): string {
	const tail = outputTail.slice(-400);
	return `Background job ${info.id} ${info.status} (exit ${info.exitCode ?? "null"}). Last output:\n${tail}`;
}

export function createBackgroundJobsExtension(options: BackgroundJobsExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		pi.registerFlag("background-jobs", {
			description: "Enable background shell job tools (bash_start, job_list, job_output, job_cancel)",
			type: "boolean",
		});

		const manager =
			options.manager ??
			new JobManager({
				onSettled: (info, tail) => {
					if (info.status === "cancelled") {
						return;
					}
					const msg = jobSummaryLine(info, tail);
					if (options.onJobSettled) {
						options.onJobSettled(msg);
					} else {
						pi.sendMessage(
							{ customType: "background-job", content: msg, display: true },
							{ triggerTurn: false, deliverAs: "nextTurn" },
						);
					}
				},
			});

		const cwd = options.cwd;

		pi.registerTool({
			name: "bash_start",
			label: "Start background job",
			description:
				"Run a shell command detached in the background. Returns a job ID immediately. Use job_output(jobId) to read output later.",
			parameters: BashStartParams,
			defaultActive: false,
			execute: async (_id: string, params: BashStartParams) => {
				const info = manager.start(params.command, { cwd, timeoutMs: params.timeoutMs });
				return {
					content: [
						text(
							`Started background job ${info.id}.\nStatus: ${info.status}\nUse job_output(jobId="${info.id}") to read output when ready.`,
						),
					],
					details: { jobId: info.id, status: info.status },
				};
			},
		});

		pi.registerTool({
			name: "job_list",
			label: "List background jobs",
			description: "List background jobs (running and optionally completed).",
			parameters: JobListParams,
			defaultActive: false,
			execute: async (_id: string, params: JobListParams) => {
				const all = manager.list();
				const include = params.includeCompleted ?? false;
				const filtered = include ? all : all.filter((j) => j.status === "running");
				if (filtered.length === 0) {
					return { content: [text("No background jobs.")], details: undefined };
				}
				const lines = filtered.map((j) => {
					const elapsed = j.endedAt ? j.durationMs : Date.now() - j.startedAt;
					const cmd = j.command.length > 60 ? `${j.command.slice(0, 60)}…` : j.command;
					return `${j.id} | ${j.status} | exit:${j.exitCode ?? "-"} | ${elapsed}ms | ${cmd}`;
				});
				return { content: [text(lines.join("\n"))], details: undefined };
			},
		});

		pi.registerTool({
			name: "job_output",
			label: "Get background job output",
			description: "Read the captured output of a background job.",
			parameters: JobOutputParams,
			defaultActive: false,
			execute: async (_id: string, params: JobOutputParams) => {
				const { info, output } = manager.output(params.jobId, { maxChars: params.maxChars });
				const lines = [
					`Job: ${info.id}`,
					`Status: ${info.status}`,
					`Exit code: ${info.exitCode ?? "-"}`,
					`Duration: ${info.durationMs ?? "-"}ms`,
					"",
					output,
				];
				return {
					content: [text(lines.join("\n"))],
					details: { jobId: info.id, status: info.status, exitCode: info.exitCode },
				};
			},
		});

		pi.registerTool({
			name: "job_cancel",
			label: "Cancel background job",
			description: "Cancel a running background job.",
			parameters: JobCancelParams,
			defaultActive: false,
			execute: async (_id: string, params: JobCancelParams) => {
				const info = await manager.cancel(params.jobId);
				return {
					content: [text(`Job ${info.id} cancelled.\nStatus: ${info.status}\nExit code: ${info.exitCode ?? "-"}`)],
					details: { jobId: info.id, status: info.status, exitCode: info.exitCode },
				};
			},
		});

		// Only running jobs hold process state that a reload would lose.
		pi.on?.("session_before_unload", () => {
			const running = manager.list().some((job) => job.status === "running");
			return running ? { cancel: true, reason: "a background job is running" } : undefined;
		});

		pi.on("session_shutdown", async () => {
			await manager.stopAll();
		});
	};
}

export default createBackgroundJobsExtension();
