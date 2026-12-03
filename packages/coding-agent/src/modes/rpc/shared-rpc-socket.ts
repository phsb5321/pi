// Authenticated connection admission for the existing shared host; this module opens no listener.
import { createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type { SharedSeatEngine } from "../../core/shared-session-engine-factory.ts";
import { serializeJsonLine } from "./jsonl.ts";
import {
	bindSharedRpcPresentation,
	type SharedRpcPeer,
	type SharedRpcPresentation,
	type SharedRpcPresentationOptions,
} from "./shared-rpc-presentation.ts";

const GRANT_TTL_MS = 30_000;
const HANDSHAKE_BYTES = 512;
const FRAME_BYTES = 1024 * 1024;
const PENDING_OUTPUT_BYTES = 2 * FRAME_BYTES;

type SeatOptions = Omit<SharedRpcPresentationOptions, "peer"> & {
	/** Current native owner authority, including after asynchronous startup. */
	assertGrantAuthority(): void;
};
type RouteState =
	| { kind: "initial" }
	| { kind: "binding" }
	| { kind: "resident"; presentation: SharedRpcPresentation }
	| { kind: "uncertain" }
	| { kind: "closed" };

interface Route {
	engine: SharedSeatEngine;
	options: SeatOptions;
	state: RouteState;
	grant?: { digest: string; expiresAt: number; expiry: ReturnType<typeof setTimeout> };
}

export interface SharedRpcSocketGrant {
	readonly token: string;
	readonly expiresAt: number;
}

export interface SharedRpcSocketSeat {
	/** Trusted host only: pass this short-lived grant to the exact native presentation. */
	issueGrant(): SharedRpcSocketGrant;
	/** The owner must reconcile an uncertain startup rather than silently retry it. */
	close(): Promise<void>;
}

export interface SharedRpcSocketConnection {
	readonly sessionId: string;
	/** Trusted host only, after verifying transcript and draft reconciliation. */
	confirmResync(): void;
}

/**
 * Bind sockets accepted by the existing private Unix listener to host-owned engines.
 * Wire input supplies only a one-use capability, never session paths or model selection.
 * The native owner remains responsible for filesystem permissions, authenticated
 * grant delivery, current provider admission, and durable effect reconciliation.
 */
export function createSharedRpcSocketAdmission() {
	const routes = new WeakMap<SharedSeatEngine, Route>();
	const grants = new Map<string, Route>();

	function revoke(route: Route): void {
		if (route.grant) {
			clearTimeout(route.grant.expiry);
			grants.delete(route.grant.digest);
		}
		route.grant = undefined;
	}

	function register(engine: SharedSeatEngine, options: SeatOptions): SharedRpcSocketSeat {
		if (routes.has(engine)) throw new Error("Shared socket engine already registered");
		const route: Route = {
			engine,
			options: { ...options, identity: { ...options.identity } },
			state: { kind: "initial" },
		};
		routes.set(engine, route);
		return {
			issueGrant() {
				if (route.state.kind !== "initial" && route.state.kind !== "resident")
					throw new Error("Shared socket seat is not eligible");
				route.options.assertGrantAuthority();
				const now = Date.now();
				if (route.grant && route.grant.expiresAt > now) throw new Error("Shared socket grant already outstanding");
				revoke(route);
				const token = randomBytes(32).toString("hex");
				const digest = grantDigest(token);
				const expiresAt = now + GRANT_TTL_MS;
				const expiry = setTimeout(() => {
					if (route.grant?.digest === digest) revoke(route);
				}, GRANT_TTL_MS);
				expiry.unref();
				route.grant = { digest, expiresAt, expiry };
				grants.set(digest, route);
				return { token, expiresAt };
			},
			async close() {
				if (route.state.kind === "closed") return;
				if (route.state.kind === "uncertain" || route.state.kind === "binding")
					throw new Error("Shared socket startup requires owner reconciliation");
				if (route.state.kind === "resident") await route.state.presentation.close();
				revoke(route);
				route.state = { kind: "closed" };
			},
		};
	}

	async function accept(socket: Socket): Promise<SharedRpcSocketConnection> {
		// The current service is Unix-only; never expose this adapter as a TCP service.
		socket.on("error", () => socket.destroy());
		try {
			if (socket.remoteAddress !== undefined) throw new Error("Shared socket requires a local Unix connection");
			const token = await readGrant(socket);
			const digest = grantDigest(token);
			const route = grants.get(digest);
			if (!route || !route.grant || route.grant.digest !== digest) throw new Error("Shared socket grant refused");
			const expiresAt = route.grant.expiresAt;
			// Consume before any async operation. Failed or uncertain attachment is not replayable.
			revoke(route);
			if (expiresAt <= Date.now()) throw new Error("Shared socket grant expired");
			const assertAuthority = () => route.options.assertGrantAuthority();
			assertAuthority();
			const peer = socketPeer(socket, assertAuthority);
			let presentation: SharedRpcPresentation;
			switch (route.state.kind) {
				case "initial":
					route.state = { kind: "binding" };
					try {
						presentation = await bindSharedRpcPresentation(route.engine, { ...route.options, peer });
						route.state = { kind: "resident", presentation };
					} catch (error) {
						route.state = { kind: "uncertain" };
						throw error;
					}
					break;
				case "resident":
					presentation = route.state.presentation;
					presentation.reconnect(route.options.identity, peer);
					break;
				default:
					throw new Error("Shared socket route unavailable");
			}
			// Startup can yield while a previously valid owner is revoked.
			assertAuthority();
			peer.writeLine(
				serializeJsonLine({ type: "shared_rpc_socket_bound", sessionId: route.options.identity.sessionId }),
			);
			return {
				sessionId: route.options.identity.sessionId,
				confirmResync() {
					assertAuthority();
					presentation.confirmResync(peer);
				},
			};
		} catch (error) {
			// Closing a rejected physical connection must not terminate its resident engine.
			socket.destroy();
			throw error;
		}
	}
	return { register, accept };
}

function grantDigest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** Consume one bounded, LF-terminated handshake; reject pre-auth command pipelining. */
function readGrant(socket: Socket): Promise<string> {
	return new Promise((resolve, reject) => {
		let buffered = Buffer.alloc(0);
		let timer: ReturnType<typeof setTimeout>;
		const cleanup = () => {
			clearTimeout(timer);
			socket.off("data", data);
			socket.off("close", closed);
			socket.off("end", closed);
			socket.pause();
		};
		const fail = (message: string) => {
			cleanup();
			reject(new Error(message));
		};
		const closed = () => fail("Shared socket closed before admission");
		const data = (chunk: Buffer) => {
			if (buffered.length + chunk.length > HANDSHAKE_BYTES) {
				fail("Shared socket handshake exceeds limit");
				return;
			}
			buffered = Buffer.concat([buffered, chunk]);
			const newline = buffered.indexOf(10);
			if (newline < 0) return;
			if (newline !== buffered.length - 1) {
				fail("Shared socket commands before admission refused");
				return;
			}
			try {
				const message: unknown = JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(buffered.subarray(0, newline)),
				);
				if (
					typeof message !== "object" ||
					message === null ||
					Object.keys(message).length !== 2 ||
					!("type" in message) ||
					message.type !== "shared_rpc_attach" ||
					!("token" in message) ||
					typeof message.token !== "string" ||
					!/^[a-f0-9]{64}$/.test(message.token)
				)
					throw new Error("Invalid shared socket grant");
				cleanup();
				resolve(message.token);
			} catch {
				fail("Invalid shared socket grant");
			}
		};
		timer = setTimeout(() => fail("Shared socket handshake timed out"), GRANT_TTL_MS);
		socket.on("data", data);
		socket.once("close", closed);
		socket.once("end", closed);
		socket.resume();
	});
}

/** Physical framing and backpressure only; EOF never closes the resident session. */
function socketPeer(socket: Socket, assertAuthority: () => void): SharedRpcPeer {
	return {
		writeLine(line) {
			// This includes extension UI during startup and asynchronous command output.
			assertAuthority();
			if (socket.destroyed || !socket.writable) throw new Error("Shared socket disconnected");
			if (Buffer.byteLength(line) + socket.writableLength > PENDING_OUTPUT_BYTES) {
				// Do not truncate a transcript or buffer unbounded output. Reconcile on reconnect.
				socket.destroy();
				throw new Error("Shared socket output budget exceeded");
			}
			socket.write(line);
		},
		async waitForOutput() {
			if (!socket.writableNeedDrain || socket.destroyed) return;
			await new Promise<void>((resolve) => {
				const done = () => {
					socket.off("drain", done);
					socket.off("close", done);
					resolve();
				};
				socket.once("drain", done);
				socket.once("close", done);
				if (socket.destroyed || !socket.writableNeedDrain) done();
			});
		},
		attachInput(onLine, onDisconnect) {
			let buffer: Buffer | undefined;
			let bytes = 0;
			let detached = false;
			const detach = () => {
				if (detached) return;
				detached = true;
				socket.off("data", data);
				socket.off("end", disconnect);
				socket.off("close", disconnect);
				buffer = undefined;
				bytes = 0;
				socket.destroy();
			};
			const disconnect = () => {
				detach();
				onDisconnect();
			};
			const decoder = new TextDecoder("utf-8", { fatal: true });
			const data = (chunk: Buffer) => {
				let start = 0;
				while (!detached && start < chunk.length) {
					const newline = chunk.indexOf(10, start);
					const end = newline < 0 ? chunk.length : newline;
					const part = chunk.subarray(start, end);
					const size = bytes + part.length;
					if (size > FRAME_BYTES) {
						disconnect();
						return;
					}
					try {
						if (newline < 0 || bytes > 0) {
							if (!buffer || buffer.length < size) {
								const next = Buffer.allocUnsafe(
									Math.min(FRAME_BYTES, Math.max(256, size, (buffer?.length ?? 0) * 2)),
								);
								if (buffer && bytes > 0) buffer.copy(next, 0, 0, bytes);
								buffer = next;
							}
							part.copy(buffer, bytes);
							bytes = size;
							if (newline < 0) return;
						}
						const line = decoder.decode(buffer ? buffer.subarray(0, bytes) : part);
						buffer = undefined;
						bytes = 0;
						assertAuthority();
						onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
					} catch {
						disconnect();
						return;
					}
					start = newline + 1;
				}
			};
			socket.on("data", data);
			socket.once("end", disconnect);
			socket.once("close", disconnect);
			if (socket.destroyed || socket.readableEnded) disconnect();
			else socket.resume();
			return detach;
		},
	};
}
