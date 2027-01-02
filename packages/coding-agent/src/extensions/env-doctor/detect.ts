/**
 * Pure project stack detection and environment health checks for env-doctor.
 * No filesystem, subprocess, or network access lives in this module.
 */

export const STACK_IDS = ["node", "npm", "pnpm", "yarn", "bun", "rust", "go", "python", "nix"] as const;
export type StackId = (typeof STACK_IDS)[number];

export interface DoctorCheck {
	name: string;
	ok: boolean;
	detail: string;
	hint: string;
}

export interface DoctorSummary {
	ok: boolean;
	total: number;
	passed: number;
	failed: number;
	text: string;
}

export const PROBE_FILES = [
	"package.json",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lockb",
	"bun.lock",
	"Cargo.toml",
	"go.mod",
	"pyproject.toml",
	"requirements.txt",
	"flake.nix",
	"shell.nix",
] as const;

const NODE_LOCKFILES: ReadonlyArray<readonly [string, StackId]> = [
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["bun.lockb", "bun"],
	["bun.lock", "bun"],
	["package-lock.json", "npm"],
	["npm-shrinkwrap.json", "npm"],
];

const PM_IDS = new Set<string>(["npm", "pnpm", "yarn", "bun"]);

function baseName(file: string): string {
	const clean = file.replace(/\\/g, "/").replace(/\/+$/, "");
	return clean.slice(clean.lastIndexOf("/") + 1);
}

function readPackageManager(manifest: string | undefined): StackId | undefined {
	if (!manifest) return undefined;
	try {
		const parsed = JSON.parse(manifest) as { packageManager?: unknown };
		if (typeof parsed.packageManager !== "string") return undefined;
		const name = parsed.packageManager.split("@")[0]?.trim();
		return name && PM_IDS.has(name) ? (name as StackId) : undefined;
	} catch {
		return undefined;
	}
}

/** Detect project stack entries from file names and file contents keyed by file name. */
export function detectProjectStack(files: string[], manifests: Record<string, string>): StackId[] {
	const names = new Set(files.map(baseName));
	for (const key of Object.keys(manifests)) names.add(baseName(key));
	const found = new Set<StackId>();

	if (names.has("package.json")) {
		found.add("node");
		const packageJsonEntry = Object.entries(manifests).find(([k]) => baseName(k) === "package.json");
		const pmFromField = readPackageManager(packageJsonEntry?.[1]);
		if (pmFromField) found.add(pmFromField);
		for (const [file, pm] of NODE_LOCKFILES) {
			if (names.has(file)) found.add(pm);
		}
		if (!pmFromField && ![...found].some((item) => PM_IDS.has(item))) found.add("npm");
	}
	if (names.has("Cargo.toml")) found.add("rust");
	if (names.has("go.mod")) found.add("go");
	if (names.has("pyproject.toml") || names.has("requirements.txt")) found.add("python");
	if (names.has("flake.nix") || names.has("shell.nix")) found.add("nix");
	return STACK_IDS.filter((id) => found.has(id));
}

interface ToolSpec {
	command: string;
	stack: StackId;
	installHint: string;
}

const TOOL_SPECS: readonly ToolSpec[] = [
	{ command: "node", stack: "node", installHint: "Install Node.js from https://nodejs.org or your package manager." },
	{ command: "npm", stack: "npm", installHint: "Install npm (bundled with Node.js) or run corepack enable." },
	{ command: "pnpm", stack: "pnpm", installHint: "Install pnpm via `corepack enable pnpm` or `npm install -g pnpm`." },
	{ command: "yarn", stack: "yarn", installHint: "Install yarn via `corepack enable yarn` or `npm install -g yarn`." },
	{
		command: "bun",
		stack: "bun",
		installHint: "Install Bun from https://bun.sh (`curl -fsSL https://bun.sh/install | bash`).",
	},
	{ command: "cargo", stack: "rust", installHint: "Install Rust and Cargo via rustup: https://rustup.rs" },
	{ command: "rustc", stack: "rust", installHint: "Install the Rust compiler via rustup: https://rustup.rs" },
	{ command: "go", stack: "go", installHint: "Install Go from https://go.dev/dl/ or your system package manager." },
	{
		command: "python3",
		stack: "python",
		installHint: "Install Python 3 from https://python.org or your package manager.",
	},
	{ command: "nix", stack: "nix", installHint: "Install Nix from https://nixos.org/download or enable flakes." },
];

/** Required commands for the given stack entries (deduplicated, stable order). */
export function requiredCommands(stack: readonly string[]): ToolSpec[] {
	const wanted = new Set(stack);
	return TOOL_SPECS.filter((spec) => wanted.has(spec.stack));
}

/** Evaluate required commands against probe results, returning one check per command. */
export function evaluateEnvironment(
	stack: readonly string[],
	availableCommands: Record<string, boolean>,
	versions: Record<string, string>,
): DoctorCheck[] {
	return requiredCommands(stack).map((spec) => {
		const ok = availableCommands[spec.command] === true;
		const version = versions[spec.command]?.trim();
		if (ok) {
			const detail = version ? `${spec.command} is available (${version})` : `${spec.command} is available`;
			return { name: spec.command, ok: true, detail, hint: "" };
		}
		return {
			name: spec.command,
			ok: false,
			detail: `${spec.command} is missing or not executable`,
			hint: spec.installHint,
		};
	});
}

/** Summarize check results into counts, an overall ok flag, and a printable report. */
export function summarizeDoctor(checks: readonly DoctorCheck[]): DoctorSummary {
	const passed = checks.filter((check) => check.ok).length;
	const failed = checks.length - passed;
	const lines = [
		failed === 0
			? `Environment OK: ${passed}/${checks.length} checks passed.`
			: `Environment issues: ${failed}/${checks.length} checks failed.`,
		...checks.map((check) => {
			const line = `${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`;
			return check.hint ? `${line}\n  Hint: ${check.hint}` : line;
		}),
	];
	return { ok: failed === 0, total: checks.length, passed, failed, text: lines.join("\n") };
}
