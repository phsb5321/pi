/** Background job manager: spawns detached shell commands with bounded output ring-buffer. */

import { spawn } from "node:child_process";
import os from "node:os";

export type JobStatus = "running" | "completed" | "error" | "cancelled";

export interface JobInfo {
	id: string;
	command: string;
	status: JobStatus;
	exitCode: number | null;
	signal: string | null;
	startedAt: number;
	endedAt?: number;
	durationMs?: number;
	outputTruncated: boolean;
	error?: string;
}

export interface JobManagerOptions {
	maxOutputBytes?: number;
	completedLimit?: number;
	maxRunningJobs?: number;
	killGraceMs?: number;
	defaultTimeoutMs?: number;
	envPassThrough?: string[];
	onSettled?: (info: JobInfo, outputTail: string) => void;
}

interface JobEntry {
	info: JobInfo;
	outputBuffer: Buffer[];
	outputBytes: number;
	outputTruncated: boolean;
	pid?: number;
	kill?: (sig: NodeJS.Signals) => void;
	settled: boolean;
	userCancelled: boolean;
	timedOut: boolean;
	settleWaiters: Array<(info: JobInfo) => void>;
	timeoutHandle?: ReturnType<typeof setTimeout>;
	killHandle?: ReturnType<typeof setTimeout>;
}

const SECRET_ENV_RE = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

let jobCounter = 0;

function makeJobId(): string {
	jobCounter += 1;
	return `job_${Date.now()}_${jobCounter}`;
}

function buildCleanEnv(passThrough: string[]): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: os.homedir(),
		TMPDIR: process.env.TMPDIR ?? "/tmp",
		LANG: process.env.LANG ?? "C.UTF-8",
	};
	for (const key of passThrough) {
		const val = process.env[key];
		if (val !== undefined) {
			env[key] = val;
		}
	}
	return env;
}

export class JobManager {
	private jobs = new Map<string, JobEntry>();
	private readonly maxOutputBytes: number;
	private readonly completedLimit: number;
	private readonly maxRunningJobs: number;
	private readonly killGraceMs: number;
	private readonly defaultTimeoutMs: number;
	private readonly envPassThrough: string[];
	private readonly onSettledCb?: (info: JobInfo, outputTail: string) => void;

	constructor(options: JobManagerOptions = {}) {
		this.maxOutputBytes = options.maxOutputBytes ?? 64 * 1024;
		this.completedLimit = options.completedLimit ?? 25;
		this.maxRunningJobs = options.maxRunningJobs ?? 8;
		this.killGraceMs = options.killGraceMs ?? 3_000;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? 600_000;
		this.envPassThrough = (options.envPassThrough ?? []).filter((k) => !SECRET_ENV_RE.test(k));
		this.onSettledCb = options.onSettled;
	}

	start(command: string, opts?: { cwd?: string; timeoutMs?: number }): JobInfo {
		if (!command || !command.trim()) {
			throw new Error("Command must not be empty.");
		}
		if (command.length > 32_000) {
			throw new Error("Command exceeds maximum length of 32,000 characters.");
		}
		const running = this.countRunning();
		if (running >= this.maxRunningJobs) {
			throw new Error(
				`Maximum concurrent background jobs reached (${this.maxRunningJobs}). Cancel or wait for a job to finish.`,
			);
		}

		const id = makeJobId();
		const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
		const info: JobInfo = {
			id,
			command,
			status: "running",
			exitCode: null,
			signal: null,
			startedAt: Date.now(),
			outputTruncated: false,
		};

		const entry: JobEntry = {
			info,
			outputBuffer: [],
			outputBytes: 0,
			outputTruncated: false,
			settled: false,
			userCancelled: false,
			timedOut: false,
			settleWaiters: [],
		};

		const child = spawn(command, {
			shell: true,
			cwd: opts?.cwd,
			env: buildCleanEnv(this.envPassThrough),
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		entry.pid = child.pid;

		entry.kill = (sig: NodeJS.Signals) => {
			if (child.pid === undefined) {
				return;
			}
			try {
				process.kill(-child.pid, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {
					// process already gone
				}
			}
		};

		this.jobs.set(id, entry);

		const appendOutput = (data: Buffer) => {
			const maxBytes = this.maxOutputBytes;
			if (entry.outputBytes + data.length > maxBytes) {
				// Drop oldest bytes
				entry.outputBuffer.push(data);
				entry.outputBytes += data.length;
				entry.outputTruncated = true;
				entry.info.outputTruncated = true;
				// Trim old buffers until we fit
				while (entry.outputBytes > maxBytes && entry.outputBuffer.length > 0) {
					const oldest = entry.outputBuffer[0];
					const excess = entry.outputBytes - maxBytes;
					if (oldest.length <= excess) {
						entry.outputBytes -= oldest.length;
						entry.outputBuffer.shift();
					} else {
						entry.outputBuffer[0] = oldest.subarray(excess);
						entry.outputBytes -= excess;
						break;
					}
				}
			} else {
				entry.outputBuffer.push(data);
				entry.outputBytes += data.length;
			}
		};

		child.stdout.on("data", (d: Buffer) => {
			appendOutput(d);
		});
		child.stderr.on("data", (d: Buffer) => {
			appendOutput(d);
		});

		const settle = (status: JobStatus, exitCode: number | null, sig: string | null, error?: string) => {
			if (entry.settled) {
				return;
			}
			entry.settled = true;
			if (entry.timeoutHandle !== undefined) {
				clearTimeout(entry.timeoutHandle);
				entry.timeoutHandle = undefined;
			}
			if (entry.killHandle !== undefined) {
				clearTimeout(entry.killHandle);
				entry.killHandle = undefined;
			}
			const now = Date.now();
			info.status = status;
			info.exitCode = exitCode;
			info.signal = sig;
			info.endedAt = now;
			info.durationMs = now - info.startedAt;
			info.outputTruncated = entry.outputTruncated;
			if (error !== undefined) {
				info.error = error;
			}
			this.pruneSafe();
			const tail = this.getOutputTail(entry, 400);
			if (this.onSettledCb) {
				this.onSettledCb({ ...info }, tail);
			}
			for (const waiter of entry.settleWaiters) {
				waiter({ ...info });
			}
			entry.settleWaiters = [];
		};

		child.on("error", (err: Error) => {
			settle("error", null, null, err.message);
		});

		child.on("close", (code: number | null, sig: NodeJS.Signals | null) => {
			if (entry.userCancelled) {
				settle("cancelled", code, sig ?? null);
			} else if (entry.timedOut) {
				settle("error", code, sig ?? null, `Timed out after ${timeoutMs}ms`);
			} else if (code !== null && code !== 0) {
				settle("error", code, sig ?? null);
			} else {
				settle("completed", code, sig ?? null);
			}
		});

		// Per-job timeout
		entry.timeoutHandle = setTimeout(() => {
			if (entry.settled) {
				return;
			}
			entry.timedOut = true;
			entry.kill?.("SIGTERM");
			entry.killHandle = setTimeout(() => {
				if (!entry.settled) {
					entry.kill?.("SIGKILL");
				}
			}, this.killGraceMs);
		}, timeoutMs);

		child.unref();

		return { ...info };
	}

	list(): JobInfo[] {
		this.pruneSafe();
		const entries = Array.from(this.jobs.values());
		entries.sort((a, b) => {
			const diff = a.info.startedAt - b.info.startedAt;
			if (diff !== 0) {
				return diff;
			}
			return a.info.id < b.info.id ? -1 : 1;
		});
		return entries.map((e) => ({ ...e.info }));
	}

	get(id: string): JobInfo | undefined {
		const entry = this.jobs.get(id);
		if (!entry) {
			return undefined;
		}
		return { ...entry.info };
	}

	output(id: string, opts?: { maxChars?: number }): { info: JobInfo; output: string } {
		const entry = this.jobs.get(id);
		if (!entry) {
			throw new Error(`Unknown background job id: ${id}`);
		}
		const maxChars = opts?.maxChars ?? 8_000;
		const raw = this.getOutputTail(entry, maxChars);
		const truncNote = entry.outputTruncated ? "\n[Output was truncated — only the last portion is shown.]" : "";
		return { info: { ...entry.info }, output: raw + truncNote };
	}

	async cancel(id: string): Promise<JobInfo> {
		const entry = this.jobs.get(id);
		if (!entry) {
			throw new Error(`Unknown background job id: ${id}`);
		}
		if (entry.info.status !== "running") {
			return { ...entry.info };
		}
		entry.userCancelled = true;
		entry.kill?.("SIGTERM");

		const killHandle = setTimeout(() => {
			if (!entry.settled) {
				entry.kill?.("SIGKILL");
			}
		}, this.killGraceMs);

		return new Promise<JobInfo>((resolve) => {
			entry.settleWaiters.push((info) => {
				clearTimeout(killHandle);
				resolve(info);
			});
		});
	}

	async stopAll(): Promise<void> {
		const running = Array.from(this.jobs.values()).filter((e) => e.info.status === "running");
		await Promise.all(running.map((e) => this.cancel(e.info.id)));
	}

	private countRunning(): number {
		let count = 0;
		for (const entry of this.jobs.values()) {
			if (entry.info.status === "running") {
				count += 1;
			}
		}
		return count;
	}

	private pruneSafe(): void {
		const settled = Array.from(this.jobs.values()).filter((e) => e.info.status !== "running");
		if (settled.length <= this.completedLimit) {
			return;
		}
		settled.sort((a, b) => {
			const diff = (a.info.endedAt ?? a.info.startedAt) - (b.info.endedAt ?? b.info.startedAt);
			if (diff !== 0) {
				return diff;
			}
			return a.info.id < b.info.id ? -1 : 1;
		});
		const toRemove = settled.slice(0, settled.length - this.completedLimit);
		for (const e of toRemove) {
			this.jobs.delete(e.info.id);
		}
	}

	private getOutputTail(entry: JobEntry, maxChars: number): string {
		const full = Buffer.concat(entry.outputBuffer).toString("utf8");
		if (full.length <= maxChars) {
			return full;
		}
		return full.slice(full.length - maxChars);
	}
}
