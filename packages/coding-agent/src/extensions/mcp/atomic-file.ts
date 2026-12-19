/**
 * Replacement of a small JSON file that every session of a host reads.
 *
 * A temp file plus rename gives readers the old or the new file, never half of one. It is NOT a transaction: two writers that each read,
 * edit and rename can still erase each other's change (last rename wins). There is no lock on purpose: a lock that is correct across crashes,
 * pid reuse and a host that must not block its event loop is more machinery than a rare server-list edit deserves. A shared host therefore
 * does not write the MCP config at all (see index.ts `saveConfig`); the standalone launcher keeps writing, with the lost-update window it
 * always had. The tool cache is an optimisation: a lost entry is fetched again.
 *
 * `writeFileAtomic` keeps the target's mode and, when the file belongs to this user, its owner. ACLs and extended attributes are not copied.
 */
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	openSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Replaces `path` (or the file a symlink at `path` points to) with `text`: a temp file in the same directory, created
 * exclusively (`wx`) with the target's mode (set with fchmod, so the umask cannot narrow it), the target's owner when it differs
 * from ours and can be kept, fsync'd, renamed over the target; the directory is fsync'd best effort. The temp is removed on
 * any failure after this call created it (a name that already existed is never unlinked).
 */
export function writeFileAtomic(path: string, text: string, tempSuffix = ".tmp"): void {
	const target = existsSync(path) ? realpathSync(path) : path;
	const existing = existsSync(target) ? statSync(target) : undefined;
	const temp = `${target}.${randomBytes(6).toString("hex")}${tempSuffix}`;
	let fd: number | undefined;
	let created = false; // only a temp THIS call created may be unlinked: after a failed exclusive open the name belongs to someone else
	try {
		const mode = existing ? existing.mode & 0o777 : 0o600;
		fd = openSync(temp, "wx", mode);
		created = true;
		fchmodSync(fd, mode); // the umask must not narrow it
		if (existing) {
			const now = fstatSync(fd);
			if (now.uid !== existing.uid || now.gid !== existing.gid) fchownSync(fd, existing.uid, existing.gid);
		}
		writeSync(fd, text);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, target);
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		if (created) rmSync(temp, { force: true });
		throw error;
	}
	try {
		const dir = openSync(dirname(target), "r");
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
	} catch {
		// Directory fsync is best effort (not every filesystem allows it).
	}
}
