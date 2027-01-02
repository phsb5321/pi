// Stream stall timeout: rejects with StreamStallError when no chunk arrives within stallMs.

/** Thrown when a ReadableStream produces no chunk within the configured idle window. */
export class StreamStallError extends Error {
	readonly stallMs: number;
	constructor(stallMs: number) {
		super(`Stream stalled: no chunk received within ${stallMs}ms`);
		this.name = "StreamStallError";
		this.stallMs = stallMs;
	}
}

/**
 * Wraps a ReadableStream as an AsyncGenerator that throws StreamStallError if no chunk
 * arrives within `stallMs` milliseconds (idle timeout, not total deadline).
 * Calls reader.cancel() on stall before re-throwing so the upstream source is released.
 */
export async function* wrapStreamWithStallTimeout<T>(
	stream: ReadableStream<T>,
	stallMs: number,
): AsyncGenerator<T, void, undefined> {
	const reader = stream.getReader();
	let readerCancelled = false;
	try {
		while (true) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const stall = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new StreamStallError(stallMs)), stallMs);
			});
			let result: Awaited<ReturnType<typeof reader.read>>;
			try {
				result = await Promise.race([reader.read(), stall]);
			} finally {
				clearTimeout(timer);
			}
			if (result.done) return;
			yield result.value;
		}
	} catch (error) {
		if (error instanceof StreamStallError) {
			readerCancelled = true;
			await reader.cancel();
		}
		throw error;
	} finally {
		if (!readerCancelled) {
			try {
				reader.releaseLock();
			} catch {
				// already released
			}
		}
	}
}
