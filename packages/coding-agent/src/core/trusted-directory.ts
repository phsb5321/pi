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
 * Refuses a `host.sock` path that is not EXACTLY what a host leaves: absent, or a socket owned by this user. A link, a directory, a FIFO, a
 * device, a plain file and an entry of another user are all refused (a plain file was a tolerated leftover in RS7-A; it is not any more).
 * `lstat` only: nothing is opened, so nothing can block. Call BEFORE any probe.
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
	if (!stat.isSocket())
		throw new Error(
			`socket path ${socketPath} is not a socket (a link, a directory, a FIFO, a device or a plain file)`,
		);
	if (stat.uid !== uid) throw new Error(`socket path ${socketPath} is not owned by the host user`);
}

export type OpenKind = "append" | "read" | "create";

/**
 * The one way the host opens a file of its own (log, ledger, lock, owner records): `lstat` FIRST and refuse anything that is not exactly a regular
 * file of this user with one link (a link, directory, FIFO, socket, device, hard link, another user's file), BEFORE any open, so a FIFO cannot
 * block the open. Then open with `O_NOFOLLOW | O_NONBLOCK`, `fstat` the descriptor and require the same dev and ino as the `lstat` (a swap in
 * between is refused). Absent: `append` and `create` create it exclusively (`O_EXCL`, 0600); `read` refuses. `create` also refuses an existing
 * file (EEXIST is returned as an error with that code). The caller closes the fd. Not atomic against the same uid replacing the entry between the two steps and the open: the dev/ino
 * comparison narrows that, it does not close it.
 */
export function openOwnedRegular(path: string, kind: OpenKind, what: string): number {
	const uid = uidOrThrow(what);
	let before: ReturnType<typeof lstatSync> | undefined;
	try {
		before = lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			throw new Error(`${what} ${path} is not readable: ${(error as Error).message}`);
	}
	if (before) {
		if (kind === "create") throw Object.assign(new Error(`${what} ${path} already exists`), { code: "EEXIST" });
		if (!before.isFile() || before.uid !== uid || before.nlink !== 1)
			throw new Error(
				`${what} ${path} is not a regular file of the host user with one link (a link, directory, FIFO, socket, device or hard link is refused)`,
			);
	} else if (kind === "read") throw new Error(`${what} ${path} does not exist`);
	const access =
		kind === "read"
			? constants.O_RDONLY
			: kind === "append"
				? constants.O_WRONLY | constants.O_APPEND
				: constants.O_WRONLY;
	const flags =
		access | constants.O_NOFOLLOW | constants.O_NONBLOCK | (before ? 0 : constants.O_CREAT | constants.O_EXCL);
	const fd = openSync(path, flags, 0o600);
	try {
		const after = fstatSync(fd);
		if (
			!after.isFile() ||
			after.uid !== uid ||
			after.nlink !== 1 ||
			(before && (after.dev !== before.dev || after.ino !== before.ino))
		)
			throw new Error(`${what} ${path} changed or is not a regular file of the host user with one link`);
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** The host log, opened for append through {@link openOwnedRegular}. The caller closes the fd. */
export function openHostLog(path: string): number {
	return openOwnedRegular(path, "append", "host log");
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
