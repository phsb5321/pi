/** LSP stdio framing: `Content-Length` headers over a byte stream, both ways. */

const HEADER_SEPARATOR = "\r\n\r\n";
const CONTENT_LENGTH = "content-length";

/** A message as bytes, with the header LSP requires. The length counts UTF-8 bytes, not characters. */
export function encodeMessage(message: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}${HEADER_SEPARATOR}`, "ascii"), body]);
}

/**
 * Turns a byte stream into message bodies. A chunk may hold part of a header, part of a body, or
 * several messages; the framer keeps what it cannot use yet.
 */
export class LspFramer {
	private buffer: Buffer = Buffer.alloc(0);
	/** Byte length of the body being waited for, once its header block has been read. */
	private bodyLength: number | undefined;

	/** The message bodies this chunk completes, in order. Throws on a header block without a usable `Content-Length`. */
	feed(chunk: Buffer): string[] {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const messages: string[] = [];
		for (;;) {
			const message = this.take();
			if (message === undefined) return messages;
			messages.push(message);
		}
	}

	private take(): string | undefined {
		if (this.bodyLength === undefined) {
			const headerEnd = this.buffer.indexOf(HEADER_SEPARATOR, 0, "ascii");
			if (headerEnd === -1) return undefined;
			this.bodyLength = contentLength(this.buffer.subarray(0, headerEnd).toString("ascii"));
			this.buffer = this.buffer.subarray(headerEnd + HEADER_SEPARATOR.length);
		}
		if (this.buffer.length < this.bodyLength) return undefined;
		const body = this.buffer.subarray(0, this.bodyLength).toString("utf8");
		this.buffer = this.buffer.subarray(this.bodyLength);
		this.bodyLength = undefined;
		return body;
	}
}

/** Header names are case-insensitive and `Content-Type` may sit next to the length, so the block is scanned by line. */
function contentLength(header: string): number {
	for (const line of header.split("\r\n")) {
		const colon = line.indexOf(":");
		if (colon === -1) continue;
		if (line.slice(0, colon).trim().toLowerCase() !== CONTENT_LENGTH) continue;
		const value = Number.parseInt(line.slice(colon + 1).trim(), 10);
		if (Number.isNaN(value) || value < 0) break;
		return value;
	}
	throw new Error(`LSP frame without a valid Content-Length header: ${JSON.stringify(header)}`);
}
