import { readFileSync } from "node:fs";

/** Field 22 of /proc/<pid>/stat (clock ticks after boot): with the pid it identifies one process. Undefined when the process is gone (or on a host without /proc). */
export function processStartTime(pid: number): string | undefined {
	try {
		const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
		return raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

/** Whether a process with this pid exists (a process of another user counts: EPERM). */
export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
