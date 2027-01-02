/**
 * Parses unified diff output from `git diff` into structured FileDiff records.
 */

export interface FileDiff {
	path: string;
	oldPath?: string;
	type: "added" | "modified" | "deleted";
	patch: string;
	additions: number;
	deletions: number;
	before?: string;
	after?: string;
	binary?: boolean;
}

export function parseDiff(output: string): FileDiff[] {
	if (!output.trim()) return [];
	const chunks = output.split(/^(?=diff --git )/m).filter((c) => c.startsWith("diff --git "));
	return chunks.flatMap((chunk) => {
		const diff = parseSingleDiff(chunk);
		return diff ? [diff] : [];
	});
}

function stripGitPrefix(p: string): string {
	if (p.startsWith("a/") || p.startsWith("b/")) return p.slice(2);
	return p;
}

function extractHeaderPaths(firstLine: string): { a: string; b: string } | undefined {
	const m = firstLine.match(/^diff --git a\/(.*) b\/(.*)$/);
	if (!m) return undefined;
	return { a: m[1]!, b: m[2]! };
}

function countStats(lines: string[]): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const line of lines) {
		if (line.startsWith("+") && !line.startsWith("+++")) {
			additions++;
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			deletions++;
		}
	}
	return { additions, deletions };
}

function parseSingleDiff(chunk: string): FileDiff | undefined {
	const lines = chunk.split("\n");
	const firstLine = lines[0];
	if (!firstLine?.startsWith("diff --git ")) return undefined;
	const headerPaths = extractHeaderPaths(firstLine);

	let type: FileDiff["type"] = "modified";
	let binary = false;
	let oldFilePath: string | undefined;
	let newFilePath: string | undefined;
	let patchStart = -1;

	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("new file mode")) {
			type = "added";
		} else if (line.startsWith("deleted file mode")) {
			type = "deleted";
		} else if (line.startsWith("Binary files")) {
			binary = true;
		} else if (line.startsWith("--- ") && patchStart < 0) {
			patchStart = i;
			const p = line.slice(4).trim();
			oldFilePath = p === "/dev/null" ? undefined : stripGitPrefix(p);
		} else if (patchStart === i - 1 && line.startsWith("+++ ")) {
			const p = line.slice(4).trim();
			newFilePath = p === "/dev/null" ? undefined : stripGitPrefix(p);
		}
	}

	const patch = patchStart >= 0 ? lines.slice(patchStart).join("\n") : "";
	const statsLines = patchStart >= 0 ? lines.slice(patchStart + 2) : [];
	const { additions, deletions } = countStats(statsLines);

	const path = type === "deleted" ? (oldFilePath ?? headerPaths?.a ?? "") : (newFilePath ?? headerPaths?.b ?? "");
	const oldPath = type === "modified" && oldFilePath !== newFilePath ? oldFilePath : undefined;

	const result: FileDiff = { path, type, patch, additions, deletions };
	if (oldPath) result.oldPath = oldPath;
	if (binary) result.binary = true;
	return result;
}
