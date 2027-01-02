/**
 * Shell decomposition, prefix extraction, substitution opacity, and redirect/directory tests.
 */

import { describe, expect, it } from "vitest";
import {
	containsCommandSubstitution,
	resolveShellPath,
	savePrefixWords,
	scanShell,
} from "../src/extensions/permissions/shell.ts";

describe("scanShell decomposition", () => {
	it("scans a simple command with resource and default one-word save prefix", () => {
		const result = scanShell("ls -la src");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands).toEqual([{ resource: "ls -la src", save: "ls *" }]);
	});

	it("splits on && and keeps each subcommand separately", () => {
		const result = scanShell("git status && rm -rf /tmp/victim");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands.map((c) => c.resource)).toEqual(["git status", "rm -rf /tmp/victim"]);
		expect(result.commands.map((c) => c.save)).toEqual(["git status *", "rm *"]);
	});

	it("splits on || and ;", () => {
		const result = scanShell("test -f a || touch a; echo done");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands.map((c) => c.resource)).toEqual(["test -f a", "touch a", "echo done"]);
	});

	it("splits on pipes", () => {
		const result = scanShell("cat foo.txt | grep bar | wc -l");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands.map((c) => c.resource)).toEqual(["cat foo.txt", "grep bar", "wc -l"]);
	});

	it("splits on newlines and background &", () => {
		const result = scanShell("echo one\necho two & echo three");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands.map((c) => c.resource)).toEqual(["echo one", "echo two", "echo three"]);
	});

	it("treats single-quoted && as one argument rather than a separator", () => {
		const result = scanShell("echo 'foo && bar'");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands).toHaveLength(1);
		expect(result.commands[0].resource).toBe("echo 'foo && bar'");
	});

	it("treats double-quoted ; and | as literal text", () => {
		const result = scanShell('echo "a; b | c"');
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands).toHaveLength(1);
	});

	it("unwraps subshells and extracts inner commands", () => {
		const result = scanShell("(git status) && (ls src)");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands.map((c) => c.resource)).toEqual(["git status", "ls src"]);
	});

	it("unwraps compound keywords like if/then/fi", () => {
		const result = scanShell("if test -f package.json; then cat package.json; fi");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands.map((c) => c.resource)).toContain("cat package.json");
	});

	it("skips standalone variable declarations as permission resources", () => {
		const result = scanShell("export FOO=bar");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands).toHaveLength(0);
	});
});

describe("prefix extraction", () => {
	it("uses two-word save for git status", () => {
		const result = scanShell("git status --short");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands[0]).toEqual({ resource: "git status --short", save: "git status *" });
	});

	it("uses three-pair save for npm run build", () => {
		const result = scanShell("npm run build -- --watch");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands[0]).toEqual({ resource: "npm run build -- --watch", save: "npm run build *" });
	});

	it("uses three-pair save for git config and docker compose", () => {
		expect(savePrefixWords(["git", "config", "user.name"])).toEqual(["git", "config", "user.name"]);
		expect(savePrefixWords(["docker", "compose", "up", "-d"])).toEqual(["docker", "compose", "up"]);
	});

	it("uses three-word save for aws/az/gh/gcloud", () => {
		expect(savePrefixWords(["aws", "s3", "ls", "s3://bucket"])).toEqual(["aws", "s3", "ls"]);
		expect(savePrefixWords(["gh", "pr", "list", "--state=open"])).toEqual(["gh", "pr", "list"]);
		expect(savePrefixWords(["gcloud", "compute", "instances", "list"])).toEqual(["gcloud", "compute", "instances"]);
	});

	it("truncates prefixes when fewer words exist than prefix depth", () => {
		expect(savePrefixWords(["git"])).toEqual(["git"]);
		expect(savePrefixWords(["npm", "run"])).toEqual(["npm", "run"]);
	});

	it("defaults to one word for unknown commands", () => {
		expect(savePrefixWords(["ripgrep", "--files"])).toEqual(["ripgrep"]);
	});
});

describe("opaque commands and substitutions", () => {
	it("flags $(...) command substitution as opaque with command-substitution reason", () => {
		expect(scanShell("cat $(cat /etc/passwd)")).toEqual({
			kind: "opaque",
			reason: "command-substitution",
		});
	});

	it("flags backtick command substitution as opaque", () => {
		const result = scanShell("cat `whoami`");
		expect(result.kind).toBe("opaque");
	});

	it("flags substitution inside double quotes as opaque", () => {
		expect(containsCommandSubstitution('echo "$(rm -rf /)"')).toBe(true);
		expect(scanShell('echo "$(rm -rf /)"').kind).toBe("opaque");
	});

	it("does not flag command substitution syntax inside single quotes", () => {
		expect(containsCommandSubstitution("echo '$(ls)'")).toBe(false);
		expect(scanShell("echo '$(ls)'").kind).toBe("scanned");
	});

	it("flags eval as dynamic-execution opaque", () => {
		expect(scanShell("eval 'rm -rf /'")).toEqual({ kind: "opaque", reason: "dynamic-execution" });
	});

	it("flags source and dot-script execution as opaque", () => {
		expect(scanShell("source ./setup.sh").kind).toBe("opaque");
		expect(scanShell(". ./setup.sh").kind).toBe("opaque");
	});

	it("flags command substitution through `command eval` wrapper", () => {
		expect(scanShell("command eval ls").kind).toBe("opaque");
	});

	it("returns opaque for unterminated quotes", () => {
		expect(scanShell("echo 'unclosed")).toEqual({ kind: "opaque", reason: "unterminated-quote" });
	});

	it("returns opaque for unterminated command substitution parens", () => {
		expect(scanShell("echo $(ls").kind).toBe("opaque");
	});

	it("parses simple heredocs into a single command resource", () => {
		const result = scanShell("cat <<EOF\nhello world\nEOF");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands).toHaveLength(1);
		expect(result.commands[0].save).toBe("cat *");
	});
});

describe("redirections and directory detection", () => {
	it("parses redirect with target into save prefix and target directory tracking", () => {
		const result = scanShell("echo hi > out.txt");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands[0].save).toBe("echo *");
		expect(result.directories).toContain("out.txt");
	});

	it("handles commandless redirect prefix", () => {
		const result = scanShell("> out.txt");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands[0].save).toBe("> *");
	});

	it("handles 2>/dev/null redirect without treating /dev/null as command word", () => {
		const result = scanShell("git status 2>/dev/null");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.commands[0].save).toBe("git status *");
		expect(result.directories).toContain("/dev/null");
	});

	it("extracts cd directory arguments as directories and skips cd itself from commands", () => {
		const result = scanShell("cd subdir && cat ../secret");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.directories).toContain("subdir");
		expect(result.directories).toContain("../secret");
		expect(result.commands.map((c) => c.resource)).toEqual(["cat ../secret"]);
	});

	it("unwraps builtin/command around cd", () => {
		const result = scanShell("builtin cd /tmp");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.directories).toContain("/tmp");
		expect(result.commands).toHaveLength(0);
	});

	it("extracts absolute path arguments for external directory evaluation", () => {
		const result = scanShell("cat /etc/passwd");
		expect(result.kind).toBe("scanned");
		if (result.kind !== "scanned") return;
		expect(result.directories).toContain("/etc/passwd");
	});

	it("resolves ~ and relative shell paths", () => {
		expect(resolveShellPath("~/x", "/work/project", "/home/pedro")).toBe("/home/pedro/x");
		expect(resolveShellPath("../secret", "/work/project", "/home/pedro")).toBe("/work/secret");
		expect(resolveShellPath("$HOME/x", "/work/project")).toBeUndefined();
	});
});
