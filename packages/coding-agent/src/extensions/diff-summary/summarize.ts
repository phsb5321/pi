import type { DiffFile } from "./parse.ts";

export interface LargestFileEntry {
	path: string;
	additions: number;
	deletions: number;
	changes: number;
}

export interface DiffSummary {
	fileCount: number;
	additions: number;
	deletions: number;
	binaryFiles: number;
	renamedFiles: number;
	newFiles: number;
	deletedFiles: number;
	largestFiles: LargestFileEntry[];
	riskScore: number;
	reasons: string[];
}

const LOCKFILE_NAMES = new Set([
	"package-lock.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lock",
	"bun.lockb",
	"cargo.lock",
	"go.sum",
	"flake.lock",
	"poetry.lock",
	"uv.lock",
	"composer.lock",
	"gemfile.lock",
]);

const CI_PATTERNS = [
	/^\.github\/workflows\//i,
	/^\.gitlab-ci\.yml$/i,
	/^\.circleci\//i,
	/^jenkinsfile$/i,
	/^azure-pipelines\.yml$/i,
	/^\.buildkite\//i,
];

const SENSITIVE_PATTERN = /(^|\/)(auth|oauth2?|crypto|security|tls|passwords?|tokens?|secrets?)([./_-]|$)/i;

function isLockfile(path: string): boolean {
	const base = path.split("/").pop()?.toLowerCase() ?? "";
	return LOCKFILE_NAMES.has(base);
}

function isMigration(path: string): boolean {
	return /(^|\/)migrations?(\/|$)/i.test(path) || /migration/i.test(path.split("/").pop() ?? "");
}

function isCiFile(path: string): boolean {
	return CI_PATTERNS.some((pattern) => pattern.test(path));
}

export function summarizeDiff(files: DiffFile[], options: { largestCount?: number } = {}): DiffSummary {
	const list = Array.isArray(files) ? files : [];
	const additions = list.reduce((sum, f) => sum + f.additions, 0);
	const deletions = list.reduce((sum, f) => sum + f.deletions, 0);
	const binaryFiles = list.filter((f) => f.binary).length;
	const renamedFiles = list.filter((f) => f.isRenamed).length;
	const newFiles = list.filter((f) => f.isNew).length;
	const deletedFiles = list.filter((f) => f.isDeleted).length;

	const largestFiles = [...list]
		.map((f) => ({
			path: f.path,
			additions: f.additions,
			deletions: f.deletions,
			changes: f.additions + f.deletions,
		}))
		.sort((a, b) => b.changes - a.changes || a.path.localeCompare(b.path))
		.slice(0, options.largestCount ?? 5);

	const reasons: string[] = [];
	let riskScore = 0;

	const locks = list.filter((f) => isLockfile(f.path));
	if (locks.length > 0) {
		riskScore += 15 * locks.length;
		reasons.push(
			`Touches lockfiles (${locks.map((f) => f.path).join(", ")}): lockfile churn can hide dependency upgrades.`,
		);
	}

	const migrations = list.filter((f) => isMigration(f.path));
	if (migrations.length > 0) {
		riskScore += 20;
		reasons.push(
			`Touches database migrations (${migrations.map((f) => f.path).join(", ")}): schema changes affect persisted data.`,
		);
	}

	const sensitive = list.filter((f) => SENSITIVE_PATTERN.test(f.path));
	if (sensitive.length > 0) {
		riskScore += 25;
		reasons.push(
			`Touches auth/crypto/security files (${sensitive.map((f) => f.path).join(", ")}): review security implications carefully.`,
		);
	}

	const ci = list.filter((f) => isCiFile(f.path));
	if (ci.length > 0) {
		riskScore += 20;
		reasons.push(
			`Touches CI configuration (${ci.map((f) => f.path).join(", ")}): changes affect build and release pipelines.`,
		);
	}

	const hugeDeletes = list.filter((f) => f.deletions > 300);
	for (const f of hugeDeletes) {
		riskScore += 20;
		reasons.push(`Huge deletion in ${f.path} (${f.deletions} deleted lines > 300 threshold).`);
	}

	if (binaryFiles > 0) {
		riskScore += 5;
		reasons.push(`Includes ${binaryFiles} binary file(s) whose contents cannot be reviewed line-by-line.`);
	}

	if (reasons.length === 0) {
		reasons.push("No high-risk paths or large deletion patterns detected.");
	}

	return {
		fileCount: list.length,
		additions,
		deletions,
		binaryFiles,
		renamedFiles,
		newFiles,
		deletedFiles,
		largestFiles,
		riskScore: Math.min(100, riskScore),
		reasons,
	};
}

export function formatDiffSummary(summary: DiffSummary): string {
	const lines = [
		`Files changed: ${summary.fileCount}`,
		`Additions: +${summary.additions}`,
		`Deletions: -${summary.deletions}`,
		`New: ${summary.newFiles} | Deleted: ${summary.deletedFiles} | Renamed: ${summary.renamedFiles} | Binary: ${summary.binaryFiles}`,
		"",
		"Largest files:",
	];
	if (summary.largestFiles.length === 0) {
		lines.push("  (none)");
	} else {
		for (const f of summary.largestFiles) {
			lines.push(`  ${f.path}: +${f.additions}/-${f.deletions} (${f.changes} changes)`);
		}
	}
	lines.push("", `Risk score: ${summary.riskScore}/100`);
	for (const reason of summary.reasons) lines.push(`  - ${reason}`);
	return lines.join("\n");
}
