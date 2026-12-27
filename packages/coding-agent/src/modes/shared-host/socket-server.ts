/**
 * Unix-socket transport between a shared host and thin pane relays (`relay/pi-relay.c`).
 *
 * Admission: the host owner calls `issueGrant(credentials)`. It writes a one-use 32-byte token to a
 * mode-0600 file in a mode-0700 directory (default `$XDG_RUNTIME_DIR/pi-shared-host`) and keeps only the
 * token's SHA-256. The relay sends "<token> <cols> <rows>\n" first. The grant is consumed before anything
 * else happens; an unknown, reused or expired token gets the same refusal.
 *
 * Seating: a pane that has no grant yet sends "open <json>\n". The host answers "ok <grant-file>\n" or
 * "refused <reason>\n" and closes; the pane then attaches with that grant. "status\n" answers one JSON
 * line. Both are admitted by the socket's owner-only permissions, like the grant files. A control line
 * carries the pane's environment, so it is bounded by MAX_FIRST_LINE_BYTES; a hello line stays short.
 *
 * After admission the relay sends frames [type u8][len u16 BE][payload]: 'd' input bytes, 'r' resize
 * (cols u16, rows u16). The host sends raw terminal output. Closing the socket (relay exit or kill)
 * detaches; the session keeps running in the host.
 *
 * Hardening (PORT-HARDEN, CHECK-SHARING-PORT findings):
 * - F3: a relay that stops reading gets at most MAX_QUEUED_BYTES of output queued. Past it, frames are
 *   dropped until the socket drains; then the screen is repainted in full instead of replaying them.
 * - F4: a pane is at most MAX_COLUMNS by MAX_ROWS, in the hello line and in every resize frame.
 * - F10: `listen` holds `<socket path>.lock` and refuses a path that a live host answers.
 * - F11: a grant that arrives while the previous relay of its client is still detaching waits for it.
 *
 * The 1.7.0 `shared-rpc-socket` / `shared-rpc-presentation` in `../rpc/` are this line's other transport:
 * JSON-lines RPC, which needs a Node renderer in every pane. The grant scheme (random token, stored
 * digest, consume before async work) follows them.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ensurePrivateDirectory } from "../../core/seat-scratch.ts";
import type {
	SharedAttachment,
	SharedClientCredentials,
	SharedInterfacePane,
	SharedSessionHost,
} from "../../core/shared-session-host.ts";
import { assertSocketPathSafe } from "../../core/trusted-directory.ts";
import { presentSharedSession, RemoteTerminal, type SharedPresentation } from "./presentation.ts";
import { RELAY_GOODBYE, SHARED_HOST_PROTOCOL } from "./protocol.ts";
import { claimLock, releaseLock } from "./socket-lock.ts";

const HELLO = /^([0-9a-f]{64}) (\d{1,4}) (\d{1,4})$/;
const MAX_HELLO_BYTES = 128;
/** The first line is a hello (short) or an open request, which carries the pane's environment. */
const MAX_FIRST_LINE_BYTES = 4 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5000;
const OPEN = "open ";
const STATUS = "status";
const RELEASE = "release ";

/** Most the host queues for one relay. Past it, output is dropped until the relay reads again (F3). */
export const MAX_QUEUED_BYTES = 256 * 1024;
/** Largest pane a relay can ask for: the host draws TUI buffers of that size for every attachment (F4). */
export const MAX_COLUMNS = 500;
export const MAX_ROWS = 200;
/** How long a grant waits for the previous relay of its client to detach (F11). */
const ATTACH_WAIT_MS = 2000;
const ATTACH_POLL_MS = 25;
/** How long a closing host waits for a relay to take its last output. */
const CLOSE_FLUSH_MS = 500;

export interface SharedSocketServerOptions {
	host: SharedSessionHost;
	socketPath: string;
	/** Directory for grant files. Default: `$XDG_RUNTIME_DIR/pi-shared-host`. */
	grantDir?: string;
	/** Grant lifetime. Default: 60 s. */
	grantTtlMs?: number;
	/** Seats the pane that sent this open request. Throws to refuse; the message reaches the pane. */
	open?: (request: unknown) => Promise<{ readonly grantFile: string }>;
	/** Lets go of the session that this request names. Throws to refuse; the message is the reason. */
	release?: (request: unknown) => Promise<void>;
	/** Answers a `status` request with one JSON line. */
	status?: () => unknown;
	/** A grant was used: the pane attached, or the host refused the attach. */
	onAttach?: (clientId: string, outcome: "attached" | "refused") => void;
	/** A grant expired unused. */
	onGrantExpired?: (clientId: string) => void;
}

/** Output state of an attached client, for probes. */
export interface Backpressure {
	/** Frames are dropped: the relay is behind by MAX_QUEUED_BYTES. */
	readonly paused: boolean;
	/** Bytes queued for the relay in this process. */
	readonly queued: number;
	/** Bytes of frames dropped since the attach. */
	readonly dropped: number;
	/** Full repaints sent after a pause (F3). */
	readonly repaints: number;
}

interface Grant {
	readonly credentials: SharedClientCredentials;
	readonly file: string;
	readonly expiry: NodeJS.Timeout;
}

function digest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** A pane size the host draws: the relay's ask, at least 1 and at most `max` (F4). */
function clampSize(requested: number, fallback: number, max: number): number {
	return Math.min(Math.max(1, Math.round(requested) || fallback), max);
}

/** True when a host accepts connections on `socketPath`. */
function answers(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = connect(socketPath);
		// A peer that never completes the connect is treated as a live host (refuse), not waited for.
		const timer = setTimeout(() => {
			probe.destroy();
			resolve(true);
		}, 3000);
		probe.once("connect", () => {
			clearTimeout(timer);
			probe.destroy();
			resolve(true);
		});
		probe.once("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
	});
}

/**
 * Output of one attachment (F3). Node buffers without limit what a stalled socket does not take, so one
 * frozen pane would grow the host that serves every session. Past the bound, frames are dropped until the
 * socket drains; the screen is then repainted in full, which is what a dropped frame needs anyway.
 */
class BoundedOutput {
	paused = false;
	dropped = 0;
	repaints = 0;
	private readonly socket: Socket;
	private readonly onResume: () => void;

	constructor(socket: Socket, onResume: () => void) {
		this.socket = socket;
		this.onResume = onResume;
		socket.on("drain", () => this.resume());
	}

	get queued(): number {
		return this.socket.writableLength;
	}

	write(data: string): void {
		const queued = this.socket.writableLength;
		const bytes = Buffer.byteLength(data);
		// The bound applies once the stream is past its high-water mark: from there every write returns
		// false, so `drain` is armed and the pause always ends. Below it a frame is always written.
		if (this.paused || (queued >= this.socket.writableHighWaterMark && queued + bytes > MAX_QUEUED_BYTES)) {
			this.paused = true;
			this.dropped += bytes;
			return;
		}
		this.socket.write(data);
	}

	private resume(): void {
		if (!this.paused) return;
		this.paused = false;
		this.repaints++;
		this.onResume();
	}
}

export class SharedSocketServer {
	private readonly options: SharedSocketServerOptions;
	private readonly grantDir: string;
	private readonly lock: string;
	private readonly grants = new Map<string, Grant>();
	private readonly terminals = new Map<string, RemoteTerminal>();
	private readonly outputs = new Map<string, BoundedOutput>();
	private readonly sockets = new Set<Socket>();
	/** Restores the terminal of an attached relay and detaches it. */
	private readonly detaches = new Map<Socket, () => void>();
	private readonly server: Server;

	private constructor(options: SharedSocketServerOptions, grantDir: string, lock: string) {
		this.options = options;
		this.grantDir = grantDir;
		this.lock = lock;
		this.server = createServer((socket) => this.accept(socket));
	}

	static async listen(options: SharedSocketServerOptions): Promise<SharedSocketServer> {
		const runtimeDir = process.env.XDG_RUNTIME_DIR;
		const grantDir = options.grantDir ?? (runtimeDir ? join(runtimeDir, "pi-shared-host") : undefined);
		if (!grantDir) throw new Error("Shared socket server needs grantDir or XDG_RUNTIME_DIR");
		// Nothing is created or changed through a leftover link: the socket path is checked first, the grants directory is created
		// (one level, never recursive, never chmod'ed) only when absent and is then lstat-validated: real directory, ours, mode 0700.
		assertSocketPathSafe(options.socketPath);
		ensurePrivateDirectory(grantDir);
		const lock = `${options.socketPath}.lock`;
		claimLock(lock, options.socketPath);
		let instance: SharedSocketServer | undefined;
		try {
			// A live host keeps its relays. A second one on the same path would silently take only the new
			// connections while the attached relays stayed on the first (F10).
			if (await answers(options.socketPath))
				throw new Error(`Shared socket ${options.socketPath} is in use by a live host`);
			rmSync(options.socketPath, { force: true });
			instance = new SharedSocketServer(options, grantDir, lock);
			await new Promise<void>((resolve, reject) => {
				instance!.server.once("error", reject);
				instance!.server.listen(options.socketPath, () => resolve());
			});
		} catch (error) {
			instance?.server.close();
			releaseLock(lock);
			throw error;
		}
		chmodSync(options.socketPath, 0o600);
		return instance;
	}

	/** Write a one-use grant for `credentials`. Returns the grant file path for the relay. */
	issueGrant(credentials: SharedClientCredentials): string {
		const token = randomBytes(32).toString("hex");
		const key = digest(token);
		const file = join(this.grantDir, `${credentials.clientId}.${key.slice(0, 12)}.grant`);
		writeFileSync(file, token, { mode: 0o600, flag: "wx" });
		const expiry = setTimeout(() => this.expire(key), this.options.grantTtlMs ?? 60_000);
		expiry.unref();
		this.grants.set(key, { credentials, file, expiry });
		return file;
	}

	/** Current pane size of an attached client, for probes. */
	size(clientId: string): { columns: number; rows: number } | undefined {
		const terminal = this.terminals.get(clientId);
		return terminal && { columns: terminal.columns, rows: terminal.rows };
	}

	/** Output state of an attached client, for probes (F3). */
	backpressure(clientId: string): Backpressure | undefined {
		const output = this.outputs.get(clientId);
		return (
			output && { paused: output.paused, queued: output.queued, dropped: output.dropped, repaints: output.repaints }
		);
	}

	async close(): Promise<void> {
		for (const key of [...this.grants.keys()]) this.revoke(key);
		// An attached pane may be on the alternate screen with mouse reporting on. Give its shell a normal terminal back
		// before the socket goes; a relay that does not read is not waited for.
		for (const detach of [...this.detaches.values()]) detach();
		for (const socket of this.sockets) {
			socket.destroySoon();
			setTimeout(() => socket.destroy(), CLOSE_FLUSH_MS).unref();
		}
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		rmSync(this.options.socketPath, { force: true });
		releaseLock(this.lock);
	}

	/** A grant that was never used: the seat stops claiming it. */
	private expire(key: string): void {
		const grant = this.revoke(key);
		if (grant) this.options.onGrantExpired?.(grant.credentials.clientId);
	}

	private revoke(key: string): Grant | undefined {
		const grant = this.grants.get(key);
		if (!grant) return undefined;
		this.grants.delete(key);
		clearTimeout(grant.expiry);
		try {
			unlinkSync(grant.file);
		} catch {
			// Already gone: the grant stays consumed either way.
		}
		return grant;
	}

	/**
	 * F11: the grant is spent before this runs, so the attach it pays for must not fail for a reason that
	 * clears by itself. "Already attached" does: the previous relay's socket is then still closing, and its
	 * detach is what frees the client. Any other refusal, or a relay that stays attached, is final.
	 */
	private async attachWhenFree(credentials: SharedClientCredentials): Promise<SharedAttachment> {
		const deadline = Date.now() + ATTACH_WAIT_MS;
		for (;;) {
			try {
				return this.options.host.attach(credentials);
			} catch (error) {
				if (!this.terminals.has(credentials.clientId) || Date.now() >= deadline) throw error;
				await new Promise((resolve) => setTimeout(resolve, ATTACH_POLL_MS));
			}
		}
	}

	/** One control line: a pane asks for a seat, a probe asks for the status, or an operator takes a session back. */
	private control(socket: Socket, line: string): void {
		const reply = (text: string) => {
			if (!socket.destroyed) socket.end(`${text}\n`);
		};
		if (line === STATUS) {
			socket.end(
				`${JSON.stringify({ protocol: SHARED_HOST_PROTOCOL, ...((this.options.status?.() as object | undefined) ?? { seats: [] }) })}\n`,
			);
			return;
		}
		const verb = line.startsWith(RELEASE) ? "release" : "open";
		const { open, release } = this.options;
		const answer = (request: unknown): Promise<string> | undefined =>
			verb === "release"
				? release?.(request).then(() => "ok")
				: open?.(request).then(({ grantFile }) => `ok ${grantFile}`);
		let request: unknown;
		try {
			request = JSON.parse(line.slice(verb.length + 1));
		} catch {
			reply(`refused malformed ${verb} request`);
			return;
		}
		const answered = answer(request);
		if (!answered) reply("refused this host does not seat panes");
		else
			answered.then(reply, (error: unknown) =>
				reply(`refused ${error instanceof Error ? error.message : `${verb} failed`}`),
			);
	}

	private accept(socket: Socket): void {
		this.sockets.add(socket);
		let refused = false;
		let admitting = false;
		const refuse = (reason: string) => {
			if (refused) return;
			refused = true;
			socket.end(`pi-shared-host: ${reason}\r\n`);
		};
		const helloTimer = setTimeout(() => refuse("no grant"), HELLO_TIMEOUT_MS);
		let pending = Buffer.alloc(0);
		let terminal: RemoteTerminal | undefined;
		let presentation: SharedPresentation | undefined;
		let output: BoundedOutput | undefined;
		let detach: (() => void) | undefined;
		const decoder = new StringDecoder("utf8");
		// An opt-in relay owns the confirmation. No byte painted by the TUI can be a control line.
		let canReopen = false;
		let confirming: ((accepted: boolean) => void) | undefined;
		let moving = false;

		const admit = async (line: string): Promise<void> => {
			const match = HELLO.exec(line);
			// Consume before any other work: a refused or failed attach is not replayable.
			const grant = match ? this.revoke(digest(match[1])) : undefined;
			if (!match || !grant) throw new Error("grant refused");
			const clientId = grant.credentials.clientId;
			// A consumed grant gets exactly one terminal notification. A second one would release a claim
			// that a newer owner has taken since.
			let notified = false;
			const notify = (outcome: "attached" | "refused") => {
				if (notified) return;
				notified = true;
				this.options.onAttach?.(clientId, outcome);
			};
			let attachment: SharedAttachment;
			try {
				attachment = await this.attachWhenFree(grant.credentials);
			} catch (error) {
				notify("refused");
				throw error;
			}
			// The pane went away while its attach was awaited: it holds nothing, so the host attachment is
			// released and the grant's owner is told once. Without that the seat claim would never be freed
			// and every later open would be refused.
			if (socket.destroyed) {
				attachment.detach();
				notify("refused");
				return;
			}
			let remote: RemoteTerminal;
			output = new BoundedOutput(socket, () => presentation?.redraw());
			this.outputs.set(clientId, output);
			remote = new RemoteTerminal(
				(data) => {
					if (!socket.destroyed && !confirming) output?.write(data.replaceAll("\0", ""));
				},
				clampSize(Number(match[2]), 80, MAX_COLUMNS),
				clampSize(Number(match[3]), 24, MAX_ROWS),
			);
			terminal = remote;
			this.terminals.set(clientId, remote);
			const reopen: SharedInterfacePane["reopen"] = async (model, child, prepare) => {
				if (!canReopen || socket.destroyed || this.terminals.get(clientId) !== remote)
					throw new Error("This relay cannot switch models. Quit and restart the pane with the current launcher.");
				if (moving) throw new Error("A model change is already in progress");
				if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9@~][A-Za-z0-9._~:@/-]*$/.test(model) || model.length > 500)
					throw new Error("Use an exact provider/model[:thinking] name");
				moving = true;
				try {
					const answer = Promise.withResolvers<boolean>();
					confirming = answer.resolve;
					socket.write(`\0?${child ? "c" : "s"} ${model}\n`);
					if (!(await answer.promise) || socket.destroyed) return false;
					const { id, name } = await prepare();
					if (socket.destroyed || this.terminals.get(clientId) !== remote) return false;
					// unregister marks the seat releasing synchronously. No new grant may win this gap.
					detach?.();
					detach = undefined;
					try {
						await this.options.host.unregister(clientId);
						socket.end(`\0!${id}${name ? ` ${name}` : ""}\n`);
					} catch {
						socket.end(
							`\r\nPi could not release this writer. Restart the host before resuming. Handoff: ${id}\r\n${RELAY_GOODBYE}`,
						);
					}
					return true;
				} finally {
					confirming = undefined;
					moving = false;
					if (detach && !socket.destroyed) {
						socket.write("\0-\n");
						presentation?.redraw();
					}
				}
			};
			presentation = attachment.present
				? // A user who quits gets the shell back: restore the terminal, then end the relay on purpose.
					attachment.present(
						remote,
						() => {
							presentation?.stop();
							socket.end(RELAY_GOODBYE);
						},
						reopen,
					)
				: presentSharedSession(attachment, remote);
			detach = () => {
				this.detaches.delete(socket);
				presentation?.stop();
				attachment.detach();
				if (this.terminals.get(clientId) === remote) this.terminals.delete(clientId);
				if (this.outputs.get(clientId) === output) this.outputs.delete(clientId);
			};
			this.detaches.set(socket, detach);
			notify("attached");
		};

		const drainFrames = () => {
			while (terminal && pending.length >= 3) {
				const length = pending.readUInt16BE(1);
				if (pending.length < 3 + length) break;
				const type = pending[0];
				const payload = pending.subarray(3, 3 + length);
				pending = pending.subarray(3 + length);
				if (type === 0x6d && !length)
					canReopen = true; // m
				else if ((type === 0x79 || type === 0x6e) && !length) {
					// y / n
					confirming?.(type === 0x79);
					confirming = undefined;
				} else if (type === 0x64) terminal.input(decoder.write(payload));
				else if (type === 0x72 && length === 4) {
					const columns = payload.readUInt16BE(0);
					const rows = payload.readUInt16BE(2);
					// A pane without a size (hidden, minimized) keeps its last one.
					if (columns >= 1 && rows >= 1) terminal.resize(Math.min(columns, MAX_COLUMNS), Math.min(rows, MAX_ROWS));
				}
			}
		};

		socket.on("data", (chunk: Buffer) => {
			if (refused) return;
			pending = Buffer.concat([pending, chunk]);
			if (!terminal) {
				if (admitting) return;
				const end = pending.indexOf(10);
				if (end < 0) {
					// A control line carries the pane's environment; a hello line stays short.
					if (pending.length > MAX_FIRST_LINE_BYTES) refuse("grant refused");
					return;
				}
				clearTimeout(helloTimer);
				const line = pending.subarray(0, end).toString("utf8");
				pending = pending.subarray(end + 1);
				if (line.startsWith(OPEN) || line.startsWith(RELEASE) || line === STATUS) {
					this.control(socket, line);
					return;
				}
				if (line.length > MAX_HELLO_BYTES) {
					refuse("grant refused");
					return;
				}
				admitting = true;
				admit(line).then(
					() => {
						admitting = false;
						if (socket.destroyed) detach?.();
						else drainFrames();
					},
					(error: unknown) => {
						admitting = false;
						refuse(error instanceof Error ? error.message : "attach refused");
					},
				);
				return;
			}
			drainFrames();
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			clearTimeout(helloTimer);
			this.sockets.delete(socket);
			confirming?.(false);
			detach?.();
			detach = undefined;
		});
	}
}
