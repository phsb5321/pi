/**
 * Seat admission for the pilot host: which session file a pane may open, and under which identity.
 *
 * Problem: the host socket accepts an `open` request from any process of the user, and the host then
 * writes the named file. Without a rule a request could name any file on disk, and two panes could
 * open one transcript and both write it.
 *
 * Solution: the host is started with one real directory, the seat's own session directory. A request
 * is served only when the real parent of its file is that directory or below it, and the file is
 * absent or a regular file (never a symlink). The client id is derived from the real path, so the
 * shared host's rules apply per file: one session id, one attachment. A hosted file gets a new grant
 * only when no pane is attached: that is a reattach, not a second writer.
 *
 * ponytail: one writer per file is checked inside this host process only. A standalone Pi that holds
 * the same file is not detected (1.7.1 has no transcript lock). Upgrade path: a lock in SessionManager.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AgentSession } from "../../core/agent-session.ts";
import type { SharedClientContext, SharedSessionHost } from "../../core/shared-session-host.ts";

export interface PilotOpenRequest {
	readonly sessionFile: string;
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	/** `provider/model` or `provider/model:thinking`, like the standalone `--model` flag. Never trusted. */
	readonly model?: string;
	/** Set by the admitted open path: the client id derived from the canonical file. */
	readonly clientId?: string;
}

/** What the opener needs before it can register a seat: the session's cwd and its session factory. */
export interface PilotSessionPlan {
	readonly cwd: string;
	create(context: SharedClientContext): Promise<AgentSession>;
}

export interface PilotSeat {
	readonly clientId: string;
	readonly sessionId: string;
	/** The real path the host writes. */
	readonly sessionFile: string;
	readonly cwd: string;
}

export interface PilotCredentials {
	readonly clientId: string;
	readonly secret: string;
}

export interface PilotOpenerOptions {
	/** The only directory tree whose session files this host serves. */
	readonly sessionsDir: string;
	plan(request: PilotOpenRequest): PilotSessionPlan | Promise<PilotSessionPlan>;
	/** Runs before a request seats a new session (not before a reattach). Throws to refuse. */
	beforeSeat?: () => void | Promise<void>;
	onRefusal?: (sessionFile: string, reason: string) => void;
}

function inside(root: string, path: string): boolean {
	return path === root || path.startsWith(root + sep);
}

export class PilotOpener {
	/** Real path of the directory this host serves. */
	readonly sessionsDir: string;
	private readonly options: PilotOpenerOptions;
	private readonly host: SharedSessionHost;
	private readonly secrets = new Map<string, string>();
	private readonly seats = new Map<string, PilotSeat>();
	private readonly opening = new Map<string, Promise<PilotSeat>>();
	/** Seats whose grant is out with a pane that has not attached yet. */
	private readonly claims = new Set<string>();
	private closed = false;

	constructor(options: PilotOpenerOptions, host: SharedSessionHost) {
		this.options = options;
		this.host = host;
		this.sessionsDir = realpathSync(options.sessionsDir);
	}

	/** Each hosted file with its attachment state. */
	list(): Array<PilotSeat & { readonly attached: boolean }> {
		return structuredClone(
			[...this.seats.values()].map((seat) => ({ ...seat, attached: this.host.isAttached(seat.clientId) })),
		);
	}

	/**
	 * The real path a request may name, or a refusal. Reads metadata only; it never opens the file.
	 * The returned path is canonical: its parent is resolved, so a symlinked directory cannot lead
	 * out of the session directory.
	 */
	resolve(sessionFile: string): { readonly file: string; readonly exists: boolean } {
		if (!isAbsolute(sessionFile)) throw this.refusal(sessionFile, "session file must be an absolute path");
		const named = resolve(sessionFile);
		const name = basename(named);
		if (name.startsWith(".")) throw this.refusal(sessionFile, "session file must be a visible named file");
		let parent: string;
		try {
			parent = realpathSync(dirname(named));
		} catch {
			throw this.refusal(sessionFile, "session directory does not exist");
		}
		if (!inside(this.sessionsDir, parent))
			throw this.refusal(sessionFile, "session file is outside the seat's session directory");
		const file = join(parent, name);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file, exists: false };
			throw error;
		}
		if (!stat.isFile() || stat.isSymbolicLink())
			throw this.refusal(sessionFile, "session file is not a regular file");
		return { file, exists: true };
	}

	/** Seat the request, or reattach to it. Throws a refusal; the message is what the pane sees. */
	async open(request: PilotOpenRequest): Promise<PilotCredentials> {
		if (this.closed) throw new Error("Shared host is closed");
		const { file } = this.resolve(request.sessionFile);
		// Two panes that name one new file race here. The first open decides for both.
		const inFlight = this.opening.get(file);
		if (inFlight) await inFlight.catch(() => undefined);
		const hosted = this.seats.get(file);
		if (hosted) {
			if (this.host.isAttached(hosted.clientId) || this.claims.has(hosted.clientId))
				throw this.refusal(file, "session file already has a writer (a pane is attached or holds its grant)");
			const secret = this.secrets.get(file);
			if (!secret) throw new Error(`Seat ${hosted.clientId} has no secret`);
			this.claims.add(hosted.clientId);
			return { clientId: hosted.clientId, secret };
		}
		const opening = this.openNow(request, file);
		this.opening.set(file, opening);
		try {
			await opening;
		} finally {
			this.opening.delete(file);
		}
		const seat = this.seats.get(file);
		const secret = seat && this.secrets.get(file);
		if (!seat || !secret) throw new Error(`Seat for ${file} was not registered`);
		return { clientId: seat.clientId, secret };
	}

	close(): void {
		this.closed = true;
	}

	/** The pane that held a seat's grant attached, was refused, or let the grant expire. */
	release(clientId: string): void {
		this.claims.delete(clientId);
	}

	private async openNow(request: PilotOpenRequest, file: string): Promise<PilotSeat> {
		await this.options.beforeSeat?.();
		const clientId = `seat-${createHash("sha256").update(file).digest("hex").slice(0, 16)}`;
		const secret = randomBytes(24).toString("hex");
		const plan = await this.options.plan({ ...request, sessionFile: file, clientId });
		const sessionId = await this.host.register({
			clientId,
			secret,
			cwd: plan.cwd,
			env: request.env,
			open: (context) => plan.create(context),
		});
		const seat: PilotSeat = { clientId, sessionId, sessionFile: file, cwd: plan.cwd };
		this.secrets.set(file, secret);
		this.seats.set(file, seat);
		this.claims.add(clientId);
		return seat;
	}

	private refusal(sessionFile: string, reason: string): Error {
		this.options.onRefusal?.(sessionFile, reason);
		return new Error(reason);
	}
}
