export interface DiffHunk {
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	section: string;
}

export interface DiffFile {
	path: string;
	oldPath: string;
	newPath: string;
	additions: number;
	deletions: number;
	hunks: DiffHunk[];
	binary: boolean;
	isNew: boolean;
	isDeleted: boolean;
	isRenamed: boolean;
	oldMode?: string;
	newMode?: string;
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	return trimmed;
}

function cleanGitPath(raw: string): string {
	const value = unquote(raw);
	if (value === "/dev/null") return value;
	return value.replace(/^[ab]\//, "");
}

function createFile(oldPath: string, newPath: string): DiffFile {
	const oldClean = cleanGitPath(oldPath);
	const newClean = cleanGitPath(newPath);
	const effective = newClean === "/dev/null" ? oldClean : newClean;
	return {
		path: effective,
		oldPath: oldClean,
		newPath: newClean,
		additions: 0,
		deletions: 0,
		hunks: [],
		binary: false,
		isNew: newClean === "/dev/null" ? false : oldClean === "/dev/null",
		isDeleted: newClean === "/dev/null",
		isRenamed: oldClean !== newClean && oldClean !== "/dev/null" && newClean !== "/dev/null",
	};
}

function finalizeFile(file: DiffFile | undefined): void {
	if (!file) return;
	if (file.isRenamed || file.isNew || file.isDeleted) return;
	// isRenamed stays false for ordinary edits even when diff --git paths matched cleanly.
	file.isRenamed = file.oldPath !== file.newPath && file.oldPath !== "/dev/null" && file.newPath !== "/dev/null";
}

interface HunkBudget {
	oldRemaining: number;
	newRemaining: number;
}

function parseHunkHeader(line: string): { hunk: DiffHunk; budget: HunkBudget } | undefined {
	const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/.exec(line);
	if (!match) return undefined;
	const oldStart = Number(match[1]);
	const oldLines = match[2] === undefined ? 1 : Number(match[2]);
	const newStart = Number(match[3]);
	const newLines = match[4] === undefined ? 1 : Number(match[4]);
	return {
		hunk: { oldStart, oldLines, newStart, newLines, section: match[5] ?? "" },
		budget: { oldRemaining: oldLines, newRemaining: newLines },
	};
}

function applyHeaderLine(file: DiffFile, line: string): void {
	if (line.startsWith("--- ")) {
		const p = cleanGitPath(line.slice(4).split("\t")[0] ?? "");
		if (p === "/dev/null") file.isNew = true;
		else file.oldPath = p;
		return;
	}
	if (line.startsWith("+++ ")) {
		const p = cleanGitPath(line.slice(4).split("\t")[0] ?? "");
		if (p === "/dev/null") file.isDeleted = true;
		else file.newPath = p;
		return;
	}
	if (line.startsWith("new file mode ")) {
		file.isNew = true;
		file.newMode = line.slice("new file mode ".length).trim();
	} else if (line.startsWith("deleted file mode ")) {
		file.isDeleted = true;
		file.oldMode = line.slice("deleted file mode ".length).trim();
	} else if (line.startsWith("old mode ")) {
		file.oldMode = line.slice("old mode ".length).trim();
	} else if (line.startsWith("new mode ")) {
		file.newMode = line.slice("new mode ".length).trim();
	} else if (line.startsWith("rename from ")) {
		file.oldPath = unquote(line.slice("rename from ".length));
		file.isRenamed = true;
	} else if (line.startsWith("rename to ")) {
		file.newPath = unquote(line.slice("rename to ".length));
		file.isRenamed = true;
	} else if (line === "GIT binary patch" || line.startsWith("Binary files ")) {
		file.binary = true;
	}
}

function syncEffectivePath(file: DiffFile): void {
	const oldP = file.oldPath === "/dev/null" ? "" : file.oldPath;
	const newP = file.newPath === "/dev/null" ? "" : file.newPath;
	file.path = newP || oldP || file.path;
}

export function parseUnifiedDiff(diffText: string): DiffFile[] {
	if (typeof diffText !== "string" || diffText.length === 0) return [];
	const files: DiffFile[] = [];
	let current: DiffFile | undefined;
	let budget: HunkBudget | undefined;
	for (const line of diffText.split(/\r?\n/)) {
		if (line.startsWith("diff --git ")) {
			finalizeFile(current);
			if (current) syncEffectivePath(current);
			const m = /^diff --git ("a\/.*?"|a\/\S+) ("b\/.*?"|b\/\S+)$/.exec(line);
			current = m ? createFile(m[1], m[2]) : createFile("", "");
			if (!m) current.path = "unknown";
			files.push(current);
			budget = undefined;
			continue;
		}
		if (!current && line.startsWith("--- ")) {
			const p = cleanGitPath(line.slice(4).split("\t")[0] ?? "");
			current = createFile(p, p === "/dev/null" ? "unnamed" : p);
			files.push(current);
		}
		if (!current) continue;
		const parsedHunk = parseHunkHeader(line);
		if (parsedHunk) {
			current.hunks.push(parsedHunk.hunk);
			budget = parsedHunk.budget;
			continue;
		}
		if (budget && (budget.oldRemaining > 0 || budget.newRemaining > 0)) {
			if (line.startsWith("+")) {
				current.additions++;
				budget.newRemaining--;
				continue;
			}
			if (line.startsWith("-")) {
				current.deletions++;
				budget.oldRemaining--;
				continue;
			}
			if (line.startsWith(" ") || line === "") {
				budget.oldRemaining--;
				budget.newRemaining--;
				continue;
			}
		}
		budget = undefined;
		applyHeaderLine(current, line);
	}
	finalizeFile(current);
	if (current) syncEffectivePath(current);
	for (const f of files) syncEffectivePath(f);
	return files;
}
