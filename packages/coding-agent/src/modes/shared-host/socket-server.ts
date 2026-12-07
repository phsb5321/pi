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
 * line. Both are admitted by the socket's owner-only permissions, like the grant files.
 *
 * After admission the relay sends frames [type u8][len u16 BE][payload]: 'd' input bytes, 'r' resize
 * (cols u16, rows u16). The host sends raw terminal output. Closing the socket (relay exit or kill)
 * detaches; the session keeps running in the host.
 *
 * Not used: the 1.7.0 `shared-rpc-socket` / `shared-rpc-presentation`. They speak JSON-lines RPC, which
 * needs a Node renderer in every pane. The grant scheme (random token, stored digest, consume before
 * async work) follows them.
 */
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SharedClientCredentials, SharedSessionHost } from "../../core/shared-session-host.ts";
import { presentSharedSession, RemoteTerminal, type SharedPresentation } from "./presentation.ts";

const HELLO = /^([0-9a-f]{64}) (\d{1,4}) (\d{1,4})$/;
/** The first line is a hello (short) or an open request, which carries the pane's environment. */
const MAX_FIRST_LINE_BYTES = 4 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 5000;
const OPEN = "open ";
const STATUS = "status";

export interface SharedSocketServerOptions {
	host: SharedSessionHost;
	socketPath: string;
	/** Directory for grant files. Default: `$XDG_RUNTIME_DIR/pi-shared-host`. */
	grantDir?: string;
	/** Grant lifetime. Default: 60 s. */
	grantTtlMs?: number;
	/** Seats the pane that sent this open request. Throws to refuse; the message reaches the pane. */
	open?: (request: unknown) => Promise<{ readonly grantFile: string }>;
	/** Answers a `status` request with one JSON line. */
	status?: () => unknown;
	/** A grant was used: the pane attached, or the host refused the attach. */
	onAttach?: (clientId: string, outcome: "attached" | "refused") => void;
	/** A grant expired unused. */
	onGrantExpired?: (clientId: string) => void;
}

interface Grant {
	readonly credentials: SharedClientCredentials;
	readonly file: string;
	readonly expiry: NodeJS.Timeout;
}

function digest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/**
 * A socket path that answers a connection belongs to a running host and is left alone. One that
 * refuses the connection was left behind by a host that died, and is removed.
 */
async function claimSocketPath(socketPath: string): Promise<void> {
	try {
		await new Promise<void>((resolve, reject) => {
			const probe = connect(socketPath, () => {
				probe.destroy();
				resolve();
			});
			probe.on("error", reject);
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		rmSync(socketPath, { force: true });
		return;
	}
	throw new Error(`Shared socket ${socketPath} is already served by another host`);
}

/**
 * The socket path lock (CHECK-SHARING-PORT F10): `<socket>.lock` names the pid of the host that owns the
 * path. The host takes it with O_EXCL before it binds and removes it when it closes. A second host on the
 * same path fails to take it and exits without touching the socket or its relays. A lock whose pid is
 * gone was left by a host that died and is replaced.
 */
function lockSocketPath(socketPath: string): () => void {
	const lockPath = `${socketPath}.lock`;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			writeSync(fd, String(process.pid));
			closeSync(fd);
			return () => {
				try {
					unlinkSync(lockPath);
				} catch {
					// Already gone.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		let pid = Number.NaN;
		try {
			pid = Number(readFileSync(lockPath, "utf8").trim());
		} catch {
			// Removed between the failed create and the read: the next attempt takes it.
		}
		if (Number.isInteger(pid) && pid > 0 && pidIsAlive(pid))
			throw new Error(`Shared socket ${socketPath} is locked by host pid ${pid}`);
		rmSync(lockPath, { force: true });
	}
	throw new Error(`Shared socket lock ${lockPath} is contested`);
}

function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists and belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export class SharedSocketServer {
	private readonly options: SharedSocketServerOptions;
	private readonly grantDir: string;
	private unlock: (() => void) | undefined;
	private readonly grants = new Map<string, Grant>();
	private readonly terminals = new Map<string, RemoteTerminal>();
	private readonly sockets = new Set<Socket>();
	private readonly server: Server;

	private constructor(options: SharedSocketServerOptions, grantDir: string) {
		this.options = options;
		this.grantDir = grantDir;
		this.server = createServer((socket) => this.accept(socket));
	}

	static async listen(options: SharedSocketServerOptions): Promise<SharedSocketServer> {
		const runtimeDir = process.env.XDG_RUNTIME_DIR;
		const grantDir = options.grantDir ?? (runtimeDir ? join(runtimeDir, "pi-shared-host") : undefined);
		if (!grantDir) throw new Error("Shared socket server needs grantDir or XDG_RUNTIME_DIR");
		const unlock = lockSocketPath(options.socketPath);
		try {
			await claimSocketPath(options.socketPath);
		} catch (error) {
			unlock();
			throw error;
		}
		mkdirSync(grantDir, { recursive: true, mode: 0o700 });
		chmodSync(grantDir, 0o700);
		const instance = new SharedSocketServer(options, grantDir);
		await new Promise<void>((resolve, reject) => {
			instance.server.once("error", reject);
			instance.server.listen(options.socketPath, () => resolve());
		});
		chmodSync(options.socketPath, 0o600);
		instance.unlock = unlock;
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

	async close(): Promise<void> {
		for (const key of [...this.grants.keys()]) this.revoke(key);
		for (const socket of this.sockets) socket.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
		this.unlock?.();
		this.unlock = undefined;
	}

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

	/** One control line: a pane asks for a seat, or a probe asks for the status. */
	private control(socket: Socket, line: string): void {
		const reply = (text: string) => {
			if (!socket.destroyed) socket.end(`${text}\n`);
		};
		if (line === STATUS) {
			socket.end(`${JSON.stringify(this.options.status?.() ?? { seats: [] })}\n`);
			return;
		}
		if (!this.options.open) {
			reply("refused this host does not seat panes");
			return;
		}
		let request: unknown;
		try {
			request = JSON.parse(line.slice(OPEN.length));
		} catch {
			reply("refused malformed open request");
			return;
		}
		this.options.open(request).then(
			({ grantFile }) => reply(`ok ${grantFile}`),
			(error: unknown) => reply(`refused ${error instanceof Error ? error.message : "open failed"}`),
		);
	}

	private accept(socket: Socket): void {
		this.sockets.add(socket);
		let refused = false;
		const refuse = (reason: string) => {
			refused = true;
			socket.end(`pi-shared-host: ${reason}\r\n`);
		};
		const helloTimer = setTimeout(() => refuse("no grant"), HELLO_TIMEOUT_MS);
		let pending = Buffer.alloc(0);
		let terminal: RemoteTerminal | undefined;
		let presentation: SharedPresentation | undefined;
		let detach: (() => void) | undefined;
		const decoder = new StringDecoder("utf8");

		const admit = (line: string): boolean => {
			const match = HELLO.exec(line);
			// Consume before any other work: a refused or failed attach is not replayable.
			const grant = match ? this.revoke(digest(match[1])) : undefined;
			if (!match || !grant) {
				refuse("grant refused");
				return false;
			}
			let attachment: ReturnType<SharedSessionHost["attach"]>;
			try {
				attachment = this.options.host.attach(grant.credentials);
			} catch (error) {
				this.options.onAttach?.(grant.credentials.clientId, "refused");
				refuse(error instanceof Error ? error.message : "attach refused");
				return false;
			}
			const clientId = grant.credentials.clientId;
			const remote = new RemoteTerminal(
				(data) => {
					if (!socket.destroyed) socket.write(data);
				},
				Number(match[2]) || 80,
				Number(match[3]) || 24,
			);
			terminal = remote;
			this.terminals.set(clientId, remote);
			presentation = presentSharedSession(attachment, remote);
			detach = () => {
				presentation?.stop();
				attachment.detach();
				if (this.terminals.get(clientId) === remote) this.terminals.delete(clientId);
			};
			this.options.onAttach?.(clientId, "attached");
			return true;
		};

		socket.on("data", (chunk: Buffer) => {
			if (refused) return;
			pending = Buffer.concat([pending, chunk]);
			if (!terminal) {
				const end = pending.indexOf(10);
				if (end < 0) {
					if (pending.length > MAX_FIRST_LINE_BYTES) refuse("grant refused");
					return;
				}
				clearTimeout(helloTimer);
				const line = pending.subarray(0, end).toString("utf8");
				pending = pending.subarray(end + 1);
				if (line.startsWith(OPEN) || line === STATUS) {
					this.control(socket, line);
					return;
				}
				if (!admit(line)) return;
			}
			while (terminal && pending.length >= 3) {
				const length = pending.readUInt16BE(1);
				if (pending.length < 3 + length) break;
				const type = pending[0];
				const payload = pending.subarray(3, 3 + length);
				pending = pending.subarray(3 + length);
				if (type === 0x64) terminal.input(decoder.write(payload));
				else if (type === 0x72 && length === 4) terminal.resize(payload.readUInt16BE(0), payload.readUInt16BE(2));
			}
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			clearTimeout(helloTimer);
			this.sockets.delete(socket);
			detach?.();
		});
	}
}
