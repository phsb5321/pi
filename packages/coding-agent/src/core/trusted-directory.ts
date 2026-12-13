/**
 * The host directory (socket, lock, grants, scratch) must be one nobody else could have planted or redirected. Fail closed:
 * a custom path is NEVER created, chmod'ed or created recursively; it must already be what it should be, or the host does not start.
 *
 * Required of the directory: absolute and canonical (`realpath` equals the path, so no link anywhere in it), a real directory, owned by
 * the effective uid, mode exactly 0700. Required of every ancestor up to `/`: a real directory (not a link), owned by that uid or by
 * root (the owner of `/`: uid 0 on a normal system; in a user namespace that does not map root it is the overflow uid, and trusting it
 * is no weaker than trusting `/` itself), and neither group- nor world-writable. A world-writable ancestor is accepted only when it is sticky (`/tmp`): there another
 * user can neither rename nor remove our entry. That is the one deviation from "no world-writable ancestor"; without it nothing under
 * `/tmp` could host.
 *
 * Checks are lstat-based and not atomic: a user who can already write as this uid, or root, can still race them. This stops a
 * different user's planted link or directory, and a mode or owner mistake; it is not a defence against the same uid.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const STICKY = 0o1000;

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
		const writable = stat.mode & 0o022;
		if (writable && !(writable === 0o002 && stat.mode & STICKY))
			throw new Error(`${what}: ancestor ${dir} is group- or world-writable`);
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
	runtimeDir: string | undefined,
	name: string,
): string {
	if (explicit) {
		assertTrustedDirectory(explicit, "shared host directory");
		return explicit;
	}
	if (!runtimeDir) throw new Error("The shared host needs a socket directory or XDG_RUNTIME_DIR");
	assertTrustedDirectory(runtimeDir, "XDG_RUNTIME_DIR", { privateMode: false });
	const dir = join(runtimeDir, name);
	try {
		lstatSync(dir);
	} catch {
		mkdirSync(dir, { mode: 0o700 });
	}
	assertTrustedDirectory(dir, "shared host directory");
	return dir;
}
