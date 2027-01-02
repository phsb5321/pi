/**
 * On-disk cassette persistence: atomic JSON writes, validation, and name sanitization.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type SecretFinding, secretFindings } from "./secrets.ts";
import type { Cassette, CassetteMetadata, HttpInteraction, RecordedInteraction } from "./types.ts";

/** Default directory for cassettes when none is specified (matches OpenCode). */
export const DEFAULT_RECORDINGS_DIR = path.resolve(process.cwd(), "test", "fixtures", "recordings");

/** Error thrown when a cassette file does not exist. */
export class CassetteNotFoundError extends Error {
	readonly cassetteName: string;
	constructor(cassetteName: string) {
		super(`Cassette "${cassetteName}" not found`);
		this.name = "CassetteNotFoundError";
		this.cassetteName = cassetteName;
	}
}

/** Error thrown when a cassette file cannot be parsed or fails validation. */
export class InvalidCassetteError extends Error {
	readonly cassetteName: string;
	constructor(cassetteName: string, description: string) {
		super(`Cassette "${cassetteName}" is invalid: ${description}`);
		this.name = "InvalidCassetteError";
		this.cassetteName = cassetteName;
	}
}

/** Error thrown when a cassette about to be written still contains possible secrets. */
export class UnsafeCassetteError extends Error {
	readonly cassetteName: string;
	readonly findings: ReadonlyArray<SecretFinding>;
	constructor(cassetteName: string, findings: ReadonlyArray<SecretFinding>) {
		super(
			`Refusing to write cassette "${cassetteName}" because it contains possible secrets: ${findings
				.map((finding) => `${finding.path} (${finding.reason})`)
				.join(", ")}`,
		);
		this.name = "UnsafeCassetteError";
		this.cassetteName = cassetteName;
		this.findings = findings;
	}
}

/**
 * Validates a cassette name and returns its absolute `.json` path inside `directory`.
 * Names may contain `[A-Za-z0-9._-]` segments (or `/` subdirectories) but never `..`, leading dots,
 * leading slashes, backslashes, or Windows drive prefixes.
 */
export function cassettePath(name: string, directory: string = DEFAULT_RECORDINGS_DIR): string {
	const clean = name.endsWith(".json") ? name.slice(0, -5) : name;
	if (!clean || path.isAbsolute(clean) || path.win32.isAbsolute(clean) || clean.includes("\\")) {
		throw new Error(`Invalid cassette name "${name}"`);
	}
	const segments = clean.split("/");
	if (segments.some((seg) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(seg) || seg.startsWith("."))) {
		throw new Error(`Invalid cassette name "${name}"`);
	}
	const root = path.resolve(directory);
	const target = path.resolve(root, `${clean}.json`);
	const relative = path.relative(root, target);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new Error(`Invalid cassette name "${name}"`);
	}
	return target;
}

/** Returns true when a cassette file already exists on disk for `name`. */
export function hasCassetteSync(name: string, options: { readonly directory?: string } = {}): boolean {
	return existsSync(cassettePath(name, options.directory ?? DEFAULT_RECORDINGS_DIR));
}

/** Removes a cassette file synchronously if it exists. */
export function removeCassetteSync(name: string, options: { readonly directory?: string } = {}): void {
	rmSync(cassettePath(name, options.directory ?? DEFAULT_RECORDINGS_DIR), { force: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function validateRequest(value: unknown, filePath: string): void {
	if (
		!isRecord(value) ||
		typeof value.method !== "string" ||
		typeof value.url !== "string" ||
		!isStringRecord(value.headers) ||
		typeof value.body !== "string"
	) {
		throw new InvalidCassetteError(filePath, "interaction has an invalid request snapshot");
	}
	if (value.bodyEncoding !== undefined && value.bodyEncoding !== "text" && value.bodyEncoding !== "base64") {
		throw new InvalidCassetteError(filePath, "request has an invalid bodyEncoding");
	}
}

function validateResponse(value: unknown, filePath: string): void {
	if (
		!isRecord(value) ||
		typeof value.status !== "number" ||
		!isStringRecord(value.headers) ||
		typeof value.body !== "string"
	) {
		throw new InvalidCassetteError(filePath, "interaction has an invalid response snapshot");
	}
	if (value.bodyEncoding !== undefined && value.bodyEncoding !== "text" && value.bodyEncoding !== "base64") {
		throw new InvalidCassetteError(filePath, "response has an invalid bodyEncoding");
	}
}

/** Validates an unknown parsed JSON value and narrows it to a `Cassette`. */
export function parseCassette(value: unknown, filePath = "<memory>"): Cassette {
	if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.interactions)) {
		throw new InvalidCassetteError(filePath, "expected { version: 1, interactions: [...] }");
	}
	const interactions: Array<RecordedInteraction> = [];
	for (const item of value.interactions) {
		if (!isRecord(item) || (item.transport !== undefined && item.transport !== "http")) {
			throw new InvalidCassetteError(filePath, 'interaction must have transport: "http"');
		}
		validateRequest(item.request, filePath);
		validateResponse(item.response, filePath);
		const request = item.request as unknown as HttpInteraction["request"];
		const rawResponse = item.response as Record<string, unknown>;
		interactions.push({
			transport: "http",
			request,
			response: {
				status: rawResponse.status as number,
				statusText: typeof rawResponse.statusText === "string" ? rawResponse.statusText : "",
				headers: rawResponse.headers as Record<string, string>,
				body: rawResponse.body as string,
				...(rawResponse.bodyEncoding === "base64" ? { bodyEncoding: "base64" as const } : {}),
				...(typeof rawResponse.durationMs === "number" ? { durationMs: rawResponse.durationMs } : {}),
			},
		});
	}
	return {
		version: 1,
		...(isRecord(value.metadata) ? { metadata: value.metadata as CassetteMetadata } : {}),
		interactions,
	};
}

/** Reads and validates a cassette JSON file. */
export async function readCassette(filePath: string): Promise<Cassette> {
	let raw: string;
	try {
		raw = await readFile(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new CassetteNotFoundError(filePath);
		}
		throw new InvalidCassetteError(filePath, error instanceof Error ? error.message : String(error));
	}
	try {
		return parseCassette(JSON.parse(raw), filePath);
	} catch (error) {
		if (error instanceof InvalidCassetteError) throw error;
		throw new InvalidCassetteError(filePath, error instanceof Error ? error.message : String(error));
	}
}

/** Reads a cassette synchronously (used on extension startup). */
export function readCassetteSync(filePath: string): Cassette {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CassetteNotFoundError(filePath);
		throw new InvalidCassetteError(filePath, error instanceof Error ? error.message : String(error));
	}
	try {
		return parseCassette(JSON.parse(raw), filePath);
	} catch (error) {
		if (error instanceof InvalidCassetteError) throw error;
		throw new InvalidCassetteError(filePath, error instanceof Error ? error.message : String(error));
	}
}

function assertSafeToWrite(filePath: string, cassette: Cassette): void {
	const findings = secretFindings(cassette);
	if (findings.length > 0) throw new UnsafeCassetteError(filePath, findings);
}

async function writeFileAtomic(target: string, content: string): Promise<void> {
	await mkdir(path.dirname(target), { recursive: true });
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, "utf8");
		await rename(temporary, target);
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
}

/** Atomically writes a cassette to `filePath` (temp file + rename) after running the secret-leak guard. */
export async function writeCassette(filePath: string, cassette: Cassette): Promise<void> {
	assertSafeToWrite(filePath, cassette);
	const content = `${JSON.stringify(cassette, null, 2)}\n`;
	await writeFileAtomic(filePath, content);
}

/** Serialized per-cassette write queue so concurrent requests never interleave appends. */
export class CassetteWriter {
	private tail: Promise<unknown> = Promise.resolve();
	private readonly filePath: string;
	private cassette: Cassette;

	constructor(filePath: string, initial?: Cassette, metadata?: CassetteMetadata, name?: string) {
		this.filePath = filePath;
		this.cassette = initial ?? {
			version: 1,
			metadata: {
				...metadata,
				name: name ?? path.basename(filePath, ".json"),
				recordedAt: new Date().toISOString(),
			},
			interactions: [],
		};
	}

	get interactions(): ReadonlyArray<RecordedInteraction> {
		return this.cassette.interactions;
	}

	/** Appends an interaction and persists the cassette atomically in append order. */
	append(interaction: RecordedInteraction): Promise<void> {
		const next: Promise<void> = this.tail.then(async () => {
			this.cassette = { ...this.cassette, interactions: [...this.cassette.interactions, interaction] };
			await writeCassette(this.filePath, this.cassette);
		});
		this.tail = next.catch(() => undefined);
		return next;
	}
}
