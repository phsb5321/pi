/**
 * The host directory (socket, lock, grants, scratch) must be one nobody else could have planted or redirected. Fail closed:
 * a custom path is NEVER created, chmod'ed or created recursively; it must already be what it should be, or the host does not start.
 *
 * Required of the directory: absolute and canonical (`realpath` equals the path, so no link anywhere in it), a real directory, owned by
 * the effective uid, mode exactly 0700. Required of every ancestor up to `/`: a real directory (not a link), owned by that uid or by
 * root (the owner of `/`: uid 0 on a normal system; in a user namespace that does not map root it is the overflow uid, and trusting it
 * is no weaker than trusting `/` itself), and neither group- nor world-writable. There is NO exception for the sticky bit: an
 * ordinary `/tmp` (mode 1777) is group- and world-writable, so a host directory under it is REFUSED; use `$XDG_RUNTIME_DIR` or a private tree.
 *
 * Checks are lstat-based and not atomic: a user who can already write as this uid, or root, can still race them. This stops a
 * different user's planted link or directory, and a mode or owner mistake; it is not a defence against the same uid.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function uidOrThrow(what: string): number {
	if (typeof process.geteuid !== "function") throw new Error(`${what}: the shared host needs a POSIX host`);
	return process.geteuid();
}

function assertAncestorsTrusted(path: string, what: string, uid: number): void {
	const rootUid = lstatSync("/").uid;
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory())
			throw new Error(`${what}: ancestor ${dir} is not a plain directory`);
		if (stat.uid !== uid && stat.uid !== rootUid)
			throw new Error(`${what}: ancestor ${dir} is owned by uid ${stat.uid}`);
		if (stat.mode & 0o022) throw new Error(`${what}: ancestor ${dir} is group- or world-writable`);
		if (dir === dirname(dir)) return;
	}
}

/** Throws unless `path` is a trusted host directory (see the file comment). Creates and changes nothing. */
export function assertTrustedDirectory(path: string, what: string, options: { privateMode?: boolean } = {}): void {
	const uid = uidOrThrow(what);
	if (resolve(path) !== path) throw new Error(`${what} ${path} must be an absolute, normalized path`);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
		if (realpathSync(path) !== path) throw new Error("it is, or lies behind, a link");
	} catch (error) {
		throw new Error(`${what} ${path} is not usable: ${(error as Error).message}`);
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${what} ${path} is not a plain directory`);
	if (stat.uid !== uid) throw new Error(`${what} ${path} is not owned by the host user`);
	if (options.privateMode !== false && (stat.mode & 0o777) !== 0o700)
		throw new Error(`${what} ${path} is not mode 0700`);
	if (options.privateMode === false && stat.mode & 0o022)
		throw new Error(`${what} ${path} is group- or world-writable`);
	assertAncestorsTrusted(path, what, uid);
}

/**
 * The host directory: `explicit` (a custom path) must already exist and be trusted. Without it the default `<runtimeDir>/<name>` is
 * used: `runtimeDir` must itself be trusted (owned, not writable by others), and only then is the one missing component created,
 * non-recursively, mode 0700.
 */
export function prepareHostDirectory(
	explicit: string | undefined,
	parentDir: string | undefined,
	name: string,
	parentName = "XDG_RUNTIME_DIR",
): string {
	if (explicit) {
		assertTrustedDirectory(explicit, "shared host directory");
		return explicit;
	}
	if (!parentDir) throw new Error(`The shared host needs an explicit directory or ${parentName}`);
	assertTrustedDirectory(parentDir, parentName, { privateMode: false });
	const dir = join(parentDir, name);
	try {
		lstatSync(dir);
	} catch {
		mkdirSync(dir, { mode: 0o700 });
	}
	assertTrustedDirectory(dir, "shared host directory");
	return dir;
}

/**
 * Refuses a `host.sock` path that is not safe to probe, replace or remove: a symlink (connect would follow it to a socket somewhere
 * else, and a probe that "answers" would report a host that is not ours), a directory, or an entry of another user. Absent is fine; a
 * stale socket or plain file of ours is a leftover the host replaces (unlinking never follows a link). Call BEFORE any probe.
 */
export function assertSocketPathSafe(socketPath: string): void {
	const uid = uidOrThrow("socket path");
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new Error(`socket path ${socketPath} is not readable: ${(error as Error).message}`);
	}
	if (stat.isSymbolicLink() || stat.isDirectory())
		throw new Error(`socket path ${socketPath} is a link or a directory`);
	if (stat.uid !== uid) throw new Error(`socket path ${socketPath} is not owned by the host user`);
}

/**
 * Opens the host log for append without following a link: `O_NOFOLLOW` refuses a leaf symlink, and the opened file must be a regular
 * file of ours with a single link (a hard link to someone else's file is refused). Created 0600 when absent. The caller closes the fd.
 */
export function openHostLog(path: string): number {
	const uid = uidOrThrow("host log");
	const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1)
			throw new Error(`host log ${path} is not a plain file of the host user with one link`);
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** The user's state home: `$XDG_STATE_HOME`, else `$HOME/.local/state`. Disk-backed; never `$XDG_RUNTIME_DIR` (a tmpfs, so RAM). */
export function defaultStateHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.XDG_STATE_HOME) return env.XDG_STATE_HOME;
	return env.HOME ? join(env.HOME, ".local", "state") : undefined;
}

/**
 * The parent of the per-seat scratch roots. A custom path must already exist and be trusted (0700, ours, trusted ancestors). The default is
 * `<state home>/pi-shared-host/scratch`: the state home must already exist and be trusted (it is never created), `pi-shared-host` under it is
 * created one level deep, 0700, and the `scratch` directory is created by the host the same way and lstat-validated. A seat's roots are left in
 * place (see seat-scratch.ts), so they must not live in RAM.
 */
export function prepareScratchParent(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (explicit) {
		assertTrustedDirectory(explicit, "seat scratch parent");
		return explicit;
	}
	return join(
		prepareHostDirectory(
			undefined,
			defaultStateHome(env),
			"pi-shared-host",
			"the state home ($XDG_STATE_HOME or $HOME/.local/state)",
		),
		"scratch",
	);
}
