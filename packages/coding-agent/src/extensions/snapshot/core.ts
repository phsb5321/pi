/**
 * SnapshotCore: content-addressed project file tree snapshots via a private git repository.
 * The private git dir lives outside the project so user .git is never touched.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFileMutationQueues } from "../../core/tools/file-mutation-queue.ts";
import { type FileDiff, parseDiff } from "./diff-parser.ts";

export type { FileDiff };

export interface SnapshotCoreOptions {
	/** Absolute path to the project directory to snapshot. */
	cwd: string;
	/** Directory where private git repos are stored. Must be outside the project. */
	storageDir: string;
	/** When false, capture() always returns undefined. Default: true. */
	enabled?: boolean;
}

const GIT_TIMEOUT_MS = 15_000;
const SAFE_CFG: string[] = ["-c", "core.bare=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false"];

interface GitEnvOpts {
	gitDir: string;
	workTree?: string;
	indexFile?: string;
}

function buildGitEnv(opts: GitEnvOpts): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: opts.gitDir };
	if (opts.workTree) env.GIT_WORK_TREE = opts.workTree;
	if (opts.indexFile) env.GIT_INDEX_FILE = opts.indexFile;
	return env;
}

function runGitText(args: string[], opts: GitEnvOpts): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			args,
			{ env: buildGitEnv(opts), timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
			(err, stdout) => {
				if (err) reject(err);
				else resolve(stdout);
			},
		);
	});
}

function runGitBuffer(gitDir: string, args: string[]): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			args,
			{
				env: { ...process.env, GIT_DIR: gitDir },
				encoding: null,
				timeout: GIT_TIMEOUT_MS,
				maxBuffer: 256 * 1024 * 1024,
			},
			(err, stdout) => {
				if (err) reject(err);
				else resolve(stdout as Buffer);
			},
		);
	});
}

function projectGitDir(storageDir: string, realCwd: string): string {
	const hash = createHash("sha256").update(realCwd).digest("hex").slice(0, 16);
	return join(storageDir, `${hash}.git`);
}

function initBareGitDir(gitDir: string): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile("git", ["init", "--bare", "-q", gitDir], { timeout: GIT_TIMEOUT_MS }, (err) => {
			if (err) reject(err);
			else resolve();
		});
	});
}

function parseLsTreeMode(line: string): { mode: string } | undefined {
	const tab = line.indexOf("\t");
	const meta = tab >= 0 ? line.slice(0, tab) : line;
	const parts = meta.trim().split(/\s+/);
	if (parts.length < 2) return undefined;
	return { mode: parts[0]! };
}

async function writeAtomic(absPath: string, content: Buffer, mode: number): Promise<void> {
	await mkdir(dirname(absPath), { recursive: true });
	const tmpPath = `${absPath}.pi-snap-${Date.now().toString(36)}`;
	try {
		await writeFile(tmpPath, content);
		await chmod(tmpPath, mode);
		await rename(tmpPath, absPath);
	} catch (err) {
		await unlink(tmpPath).catch(() => undefined);
		throw err;
	}
}

export class SnapshotCore {
	private realCwd: string | undefined;
	private gitDir: string | undefined;
	private initPromise: Promise<void> | undefined;
	private readonly opts: SnapshotCoreOptions;

	constructor(opts: SnapshotCoreOptions) {
		this.opts = opts;
	}

	private async ensureInit(): Promise<{ gitDir: string; realCwd: string }> {
		if (this.gitDir && this.realCwd) return { gitDir: this.gitDir, realCwd: this.realCwd };
		if (!this.initPromise) {
			this.initPromise = this.doInit();
		}
		await this.initPromise;
		return { gitDir: this.gitDir!, realCwd: this.realCwd! };
	}

	private async doInit(): Promise<void> {
		const resolved = await realpath(this.opts.cwd).catch(() => this.opts.cwd);
		const dir = projectGitDir(this.opts.storageDir, resolved);
		await mkdir(dir, { recursive: true });
		try {
			await stat(join(dir, "HEAD"));
		} catch {
			await initBareGitDir(dir);
		}
		this.realCwd = resolved;
		this.gitDir = dir;
	}

	async capture(): Promise<string | undefined> {
		if (!(this.opts.enabled ?? true)) return undefined;
		try {
			const { gitDir, realCwd } = await this.ensureInit();
			const indexFile = join(gitDir, "pi-snap-index");
			await unlink(`${indexFile}.lock`).catch(() => undefined);
			await runGitText([...SAFE_CFG, "add", "-A", "--", "."], { gitDir, workTree: realCwd, indexFile });
			const out = await runGitText([...SAFE_CFG, "write-tree"], { gitDir, indexFile });
			return out.trim() || undefined;
		} catch {
			return undefined;
		}
	}

	async files(from: string, to: string): Promise<string[]> {
		if (from === to) return [];
		const { gitDir } = await this.ensureInit();
		const out = await runGitText(["diff-tree", "-r", "--name-only", from, to], { gitDir });
		return out
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((p) => p.replaceAll("\\", "/"));
	}

	async diff(opts: { from: string; to: string; context?: number; paths?: string[] }): Promise<FileDiff[]> {
		if (opts.from === opts.to) return [];
		const { gitDir } = await this.ensureInit();
		const args = [...SAFE_CFG, "diff", `--unified=${opts.context ?? 3}`, opts.from, opts.to];
		if (opts.paths && opts.paths.length > 0) args.push("--", ...opts.paths);
		const out = await runGitText(args, { gitDir });
		return parseDiff(out);
	}

	async restore(opts: { files: ReadonlyMap<string, string> }): Promise<void> {
		if (opts.files.size === 0) return;
		const { gitDir, realCwd } = await this.ensureInit();
		const entries = [...opts.files.entries()];
		const absPaths = entries.map(([p]) => join(realCwd, p));
		await withFileMutationQueues(absPaths, async () => {
			await Promise.allSettled(
				entries.map(([relPath, treeId]) => this.restoreOne(gitDir, realCwd, relPath, treeId)),
			);
		});
	}

	private async restoreOne(gitDir: string, realCwd: string, relPath: string, treeId: string): Promise<void> {
		const absPath = join(realCwd, relPath);
		const lsOut = await runGitText(["ls-tree", "-r", treeId, "--", relPath], { gitDir }).catch(() => "");
		const entry = parseLsTreeMode(lsOut.trim());
		if (!entry) {
			await unlink(absPath).catch(() => undefined);
			return;
		}
		const content = await runGitBuffer(gitDir, ["show", `${treeId}:${relPath}`]);
		const mode = entry.mode === "100755" ? 0o755 : 0o644;
		await writeAtomic(absPath, content, mode);
	}
}
