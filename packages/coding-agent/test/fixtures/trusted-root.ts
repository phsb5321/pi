/**
 * A private trusted root for a test whose fixture goes through the product's directory check (`assertTrustedDirectory`): the socket
 * directory, the scratch parent and the state home must have ancestors that are real directories of this user (or of root) and are
 * neither group- nor world-writable. The product refuses a sticky `/tmp` or `/dev/shm` (mode 1777) by design, and a CI test user's
 * `$XDG_RUNTIME_DIR` and tmp dir are often exactly that. So each candidate is checked with the product's own check and the first
 * trusted one is used; nothing is created under a refused one.
 */
import { lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { assertTrustedDirectory } from "../../src/core/trusted-directory.ts";

/** Whether the product would accept a host directory directly under `parent`. */
function isTrustedParent(parent: string): boolean {
	try {
		assertTrustedDirectory(parent, "test root parent", { privateMode: false });
		return true;
	} catch {
		return false;
	}
}

/**
 * The user's state home, trusted: `$XDG_STATE_HOME`, else `$HOME/.local/state` created 0700 when missing (the product never creates it).
 * Undefined when that home and `$HOME` are both untrusted.
 */
export function trustedStateHome(): string | undefined {
	const explicit = process.env.XDG_STATE_HOME;
	if (explicit !== undefined && isTrustedParent(explicit)) return explicit;
	const home = homedir();
	if (!isTrustedParent(home)) return undefined;
	const local = join(home, ".local");
	const state = join(local, "state");
	let localAbsent = false;
	try {
		lstatSync(local);
	} catch (error) {
		localAbsent = (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (isTrustedParent(local) || localAbsent) {
		try {
			if (!isTrustedParent(state)) mkdirSync(state, { recursive: true, mode: 0o700 });
		} catch {
			// Fall through to the private state directory below.
		}
		if (isTrustedParent(state)) return state;
	}
	// A CI test user's $HOME/.local can be group-writable from the image's umask 002. Do not chmod or trust it; use a private
	// 0700 state directory directly under the trusted home instead.
	const fallback = join(home, ".pi-shared-host-test-state");
	try {
		if (!isTrustedParent(fallback)) mkdirSync(fallback, { recursive: true, mode: 0o700 });
	} catch {
		return undefined;
	}
	return isTrustedParent(fallback) ? fallback : undefined;
}

/** A fresh mode-0700 root (mkdtemp, whatever the umask) under `$XDG_RUNTIME_DIR`, the state home, or the tmp dir: the first that is trusted. `prefix` ends in `-`. */
export function makeTrustedRoot(prefix: string): string {
	const runtime = process.env.XDG_RUNTIME_DIR;
	const tmp = tmpdir();
	const parent =
		(runtime !== undefined && isTrustedParent(runtime) ? runtime : undefined) ??
		trustedStateHome() ??
		(isTrustedParent(tmp) ? tmp : undefined);
	if (parent === undefined)
		throw new Error(
			`no trusted parent for a test root: $XDG_RUNTIME_DIR, the state home, $HOME (${homedir()}) and the tmp dir (${tmp}) each have a group- or world-writable ancestor, a link or another owner`,
		);
	return mkdtempSync(join(parent, prefix));
}
