/**
 * Shell permission analysis: OpenCode's pure bash/zsh scanner plus multi-word save prefixes
 * (`TWO_WORD` / `THREE_WORD` / `THREE_PAIR` from core/src/shell/parse.ts) and cwd directory tracking.
 *
 * Command substitutions (`$(...)`, backticks) and `eval` are reported as `opaque` so a permission
 * engine can never auto-approve `cat $(...)` under a `cat *` allow rule. When a deny rule exists for
 * the shell action, opaque commands fail closed (OpenCode's `UnverifiableError` semantics).
 */

import { homedir } from "node:os";
import path from "node:path";
import { scan as coreScan } from "./shell-scan-core.ts";

const TWO_WORD = new Set([
	"bazel",
	"brew",
	"bun",
	"cargo",
	"cdk",
	"cf",
	"cmake",
	"composer",
	"consul",
	"crictl",
	"deno",
	"docker",
	"eksctl",
	"firebase",
	"flyctl",
	"git",
	"go",
	"gradle",
	"helm",
	"heroku",
	"hugo",
	"ip",
	"kind",
	"kubectl",
	"kustomize",
	"make",
	"mc",
	"minikube",
	"mongosh",
	"mysql",
	"mvn",
	"ng",
	"npm",
	"npx",
	"nvm",
	"nx",
	"openssl",
	"pip",
	"pipenv",
	"pnpm",
	"poetry",
	"podman",
	"psql",
	"pulumi",
	"python",
	"pyenv",
	"rake",
	"rbenv",
	"redis-cli",
	"rustup",
	"serverless",
	"skaffold",
	"sls",
	"sst",
	"swift",
	"systemctl",
	"terraform",
	"tmux",
	"turbo",
	"ufw",
	"vault",
	"vercel",
	"volta",
	"wp",
	"yarn",
]);

const THREE_WORD = new Set(["aws", "az", "doctl", "gcloud", "gh", "sfdx"]);

const THREE_PAIR = new Set([
	"bun run",
	"bun x",
	"cargo add",
	"cargo run",
	"consul kv",
	"deno task",
	"docker builder",
	"docker compose",
	"docker container",
	"docker image",
	"docker network",
	"docker volume",
	"eksctl create",
	"git config",
	"git remote",
	"git stash",
	"ip addr",
	"ip link",
	"ip netns",
	"ip route",
	"kind create",
	"kubectl kustomize",
	"kubectl rollout",
	"mc admin",
	"npm exec",
	"npm init",
	"npm run",
	"npm view",
	"opencode api",
	"openssl req",
	"openssl x509",
	"pnpm dlx",
	"pnpm exec",
	"pnpm run",
	"podman container",
	"podman image",
	"pulumi stack",
	"terraform workspace",
	"vault auth",
	"vault kv",
	"yarn dlx",
	"yarn run",
]);

const CWD_COMMANDS = new Set(["cd", "chdir", "pushd"]);

export type ShellScanResult =
	| {
			kind: "scanned";
			commands: Array<{ resource: string; save: string }>;
			directories: string[];
	  }
	| { kind: "opaque"; reason: string };

/** Compute the save-prefix tokens for an unquoted command word list (OpenCode `prefix()`). */
export function savePrefixWords(tokens: readonly string[]): string[] {
	const head = tokens[0] ?? "";
	if (tokens.length > 1 && THREE_PAIR.has(`${head} ${tokens[1]}`)) return tokens.slice(0, 3);
	if (THREE_WORD.has(head)) return tokens.slice(0, 3);
	return TWO_WORD.has(head) ? tokens.slice(0, 2) : tokens.slice(0, 1);
}

/** True when `command` contains an unquoted `$(...)` or backtick substitution outside single quotes. */
export function containsCommandSubstitution(command: string): boolean {
	let quote: "'" | '"' | "$'" | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1];
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			continue;
		}
		if (quote === "$'") {
			if (ch === "\\") i++;
			else if (ch === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && next && '$`"\\\n'.includes(next)) {
				i++;
				continue;
			}
			if (ch === '"') quote = undefined;
			else if (ch === "`" || (ch === "$" && next === "(")) return true;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "'") quote = "'";
		else if (ch === '"') quote = '"';
		else if (ch === "$" && next === "'") {
			quote = "$'";
			i++;
		} else if (ch === "$" && next === "(") return true;
		else if (ch === "`") return true;
	}
	return false;
}

function isDynamicWord(raw: string): boolean {
	const trimmed = raw.trimStart();
	return trimmed.startsWith("$") || trimmed.startsWith("`");
}

function unwrapPrecursor(words: readonly string[]): string[] {
	let index = 0;
	while (words[index] === "builtin" || words[index] === "command") {
		const wrapper = words[index];
		index++;
		while (words[index]?.startsWith("-")) {
			const flag = words[index];
			index++;
			if (flag === "--") break;
			if (wrapper === "command" && /^-[p]*[vV]/.test(flag)) return [...words];
		}
	}
	return words.slice(index);
}

function isEvalInvocation(words: readonly string[]): boolean {
	const unwrapped = unwrapPrecursor(words);
	const head = unwrapped[0];
	return head === "eval" || head === "source" || head === ".";
}

function extractDirectoryArgs(words: readonly string[]): string[] {
	const dirs: string[] = [];
	let endOfOptions = false;
	for (const word of words.slice(1)) {
		if (!endOfOptions && word === "--") {
			endOfOptions = true;
			continue;
		}
		if (word === "-") continue;
		if (!endOfOptions && word.startsWith("-")) continue;
		dirs.push(word);
	}
	return dirs;
}

function isPathLikeArgument(word: string): boolean {
	if (word.length === 0 || word.startsWith("-")) return false;
	if (word === "~" || word === "~+" || word === "..") return true;
	if (word.startsWith("~/") || word.startsWith("~+/") || word.startsWith("../") || word.startsWith("./")) return true;
	return word.startsWith("/") || word.includes("/");
}

function expandDirectory(raw: string, cwd: string, home: string): string | undefined {
	if (raw.includes("$") || raw.includes("`") || raw.includes("*") || raw.includes("?")) return undefined;
	let value = raw;
	if (value === "~") value = home;
	else if (value.startsWith("~/")) value = path.join(home, value.slice(2));
	else if (value === "~+") value = cwd;
	else if (value.startsWith("~+/")) value = path.join(cwd, value.slice(3));
	return path.resolve(cwd, value);
}

export interface ScanShellOptions {
	/** Working directory used to resolve relative directory arguments. Default: process.cwd(). */
	cwd?: string;
	/** Home directory used to expand `~`. Default: os.homedir(). */
	home?: string;
	/** Shell dialect for the core scanner (`bash` by default). */
	dialect?: "bash" | "zsh" | "posix";
}

/**
 * Decompose a shell command into permission resources (`resource`) and save prefixes (`save`),
 * plus directories it touches via `cd` and path-like arguments. Returns `opaque` for unparseable
 * shell, command substitution (`$(...)` / backticks), `eval`/`source`/`.'`, and dynamic command names.
 */
export function scanShell(command: string, options: ScanShellOptions = {}): ShellScanResult {
	void options.cwd;
	void options.home;
	const core = coreScan(command, options.dialect ?? "bash");
	if (core.kind === "opaque") return { kind: "opaque", reason: core.reason };

	const hasSubstitution = containsCommandSubstitution(command);
	const commands: Array<{ resource: string; save: string }> = [];
	const directories: string[] = [];

	for (const item of core.commands) {
		const rawWords =
			item.redirectWordCount !== undefined ? item.rawWords.slice(0, item.redirectWordCount) : item.rawWords;
		const words = rawWords.length > 0 ? rawWords.map((_, i) => item.words[i] ?? rawWords[i]) : item.words;
		if (hasSubstitution || isEvalInvocation(words) || isDynamicWord(words[0] ?? "")) {
			return { kind: "opaque", reason: isEvalInvocation(words) ? "dynamic-execution" : "command-substitution" };
		}
		if (item.declaration) continue;

		if (item.redirectPrefixEnd !== undefined) {
			const head = item.resource.slice(0, item.redirectPrefixEnd);
			const next = item.resource[item.redirectPrefixEnd];
			const separator = next === "\t" || next === "\n" ? next : " ";
			commands.push({ resource: item.resource, save: `${head}${separator}*` });
			continue;
		}

		const unwrapped = unwrapPrecursor(words);
		if (CWD_COMMANDS.has(unwrapped[0] ?? "")) {
			const dirs = extractDirectoryArgs(unwrapped);
			for (const d of dirs) directories.push(d);
			if (dirs.length > 0) continue;
		}

		for (const word of words.slice(1)) {
			if (isPathLikeArgument(word)) directories.push(word);
		}
		// Also collect redirect targets (e.g. `> ../out.txt`), which appear after the command words.
		for (const target of redirectTargets(item.resource, words.length > 0 ? words[0] : undefined)) {
			directories.push(target);
		}

		const selected = savePrefixWords(words);
		commands.push({ resource: item.resource, save: `${selected.join(" ")} *` });
	}

	return { kind: "scanned", commands, directories };
}

/** Extract literal file targets of `>`/`>>` redirections from the raw resource string. */
export function redirectTargets(resource: string, head?: string): string[] {
	const targets: string[] = [];
	// Strip leading command words up to the first unquoted redirection operator.
	let i = 0;
	let quote: string | undefined;
	for (; i < resource.length; i++) {
		const ch = resource[i];
		if (quote) {
			if (ch === quote) quote = undefined;
			else if (ch === "\\" && quote === '"') i++;
			continue;
		}
		if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "\\") i++;
		else if (ch === ">") break;
	}
	const tail = resource.slice(i);
	const re = /(?:^|\s|[0-9]|&)>>?\s*([^\s;&|<>]+)|>\s*([^\s;&|<>]+)/g;
	for (const match of tail.matchAll(re)) {
		const raw = match[1] ?? match[2];
		if (!raw || raw.startsWith("&") || /^\d+$/.test(raw)) continue;
		const cleaned = raw.replace(/^['"]|['"]$/g, "");
		if (head && cleaned === head) continue;
		targets.push(cleaned);
	}
	return targets;
}

/** Resolve a directory or file argument against `cwd` (expanding leading `~` with `home`). */
export function resolveShellPath(value: string, cwd: string, home = homedir()): string | undefined {
	return expandDirectory(value, cwd, home);
}
