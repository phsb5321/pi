/**
 * Unix-socket transport between a shared host and thin pane relays (`relay/pi-relay.c`).
 *
 * Admission: the host owner calls `issueGrant(credentials)`. It writes a one-use 32-byte token to a
 * mode-0600 file in a mode-0700 directory (default `$XDG_RUNTIME_DIR/pi-shared-host`) and keeps only the
 * token's SHA-256. The relay sends "<token> <cols> <rows>\n" first. The grant is consumed before anything
 * else happens; an unknown, reused or expired token gets the same refusal.
 *
 * After admission the relay sends frames [type u8][len u16 BE][payload]: 'd' input bytes, 'r' resize
 * (cols u16, rows u16). The host sends raw terminal output. Closing the socket (relay exit or kill)
 * detaches; the session keeps running in the host.
 *
 * Not used: the 1.7.0 `shared-rpc-socket` / `shared-rpc-presentation`. They are absent from this source
 * tree and speak JSON-lines RPC, which needs a Node renderer in every pane. The grant scheme (random
 * token, stored digest, consume before async work) follows them.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SharedClientCredentials, SharedSessionHost } from "../../core/shared-session-host.ts";
import { presentSharedSession, RemoteTerminal, type SharedPresentation } from "./presentation.ts";

const HELLO = /^([0-9a-f]{64}) (\d{1,4}) (\d{1,4})$/;
const MAX_HELLO_BYTES = 128;
const HELLO_TIMEOUT_MS = 5000;

export interface SharedSocketServerOptions {
	host: SharedSessionHost;
	socketPath: string;
	/** Directory for grant files. Default: `$XDG_RUNTIME_DIR/pi-shared-host`. */
	grantDir?: string;
	/** Grant lifetime. Default: 60 s. */
	grantTtlMs?: number;
}

interface Grant {
	readonly credentials: SharedClientCredentials;
	readonly file: string;
	readonly expiry: NodeJS.Timeout;
}

function digest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export class SharedSocketServer {
	private readonly options: SharedSocketServerOptions;
	private readonly grantDir: string;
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
		mkdirSync(grantDir, { recursive: true, mode: 0o700 });
		chmodSync(grantDir, 0o700);
		rmSync(options.socketPath, { force: true });
		const instance = new SharedSocketServer(options, grantDir);
		await new Promise<void>((resolve, reject) => {
			instance.server.once("error", reject);
			instance.server.listen(options.socketPath, () => resolve());
		});
		chmodSync(options.socketPath, 0o600);
		return instance;
	}

	/** Write a one-use grant for `credentials`. Returns the grant file path for the relay. */
	issueGrant(credentials: SharedClientCredentials): string {
		const token = randomBytes(32).toString("hex");
		const key = digest(token);
		const file = join(this.grantDir, `${credentials.clientId}.${key.slice(0, 12)}.grant`);
		writeFileSync(file, token, { mode: 0o600, flag: "wx" });
		const expiry = setTimeout(() => this.revoke(key), this.options.grantTtlMs ?? 60_000);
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
			return true;
		};

		socket.on("data", (chunk: Buffer) => {
			if (refused) return;
			pending = Buffer.concat([pending, chunk]);
			if (!terminal) {
				const end = pending.indexOf(10);
				if (end < 0) {
					if (pending.length > MAX_HELLO_BYTES) refuse("grant refused");
					return;
				}
				clearTimeout(helloTimer);
				const line = pending.subarray(0, end).toString("latin1");
				pending = pending.subarray(end + 1);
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
