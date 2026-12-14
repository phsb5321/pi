import { type BigIntStats, lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";

export const ROOTS_PER_BATCH = 64;
const Natural = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const FileStamp = Type.String({ pattern: "^[0-9]+:[0-9]+$" });
const DirStamp = Type.String({ pattern: "^[0-9]+:[0-9]+:-?[0-9]+:-?[0-9]+$" });
const Name = Type.String({ pattern: "^(?!\\.{1,2}$)[^/\\u0000]+$" });
export const LedgerState = Type.Union([Type.Literal("created"), Type.Literal("released")]);
const Summary = Type.Object({ lines: Natural, malformed: Natural, truncated: Type.Boolean() });
const Walk = Type.Object({
	entries: Natural,
	bytes: Natural,
	truncated: Type.Boolean(),
	stack: Type.Array(Type.Object({ name: Name, offset: Natural, stamp: DirStamp }), { minItems: 1 }),
});
const CursorSchema = Type.Object({
	version: Type.Literal(1),
	parent: Type.String(),
	parentStamp: DirStamp,
	parentOffset: Natural,
	parentDone: Type.Boolean(),
	coverageIncomplete: Type.Boolean(),
	ledgerFile: Type.Union([Type.Object({ size: Natural, stamp: FileStamp }), Type.Null()]),
	ledger: Summary,
	ledgerUnreadable: Type.Boolean(),
	batch: Type.Array(Type.String({ pattern: "^seat-[^/\\u0000]*$" }), {
		maxItems: ROOTS_PER_BATCH,
		uniqueItems: true,
	}),
	states: Type.Array(Type.Union([LedgerState, Type.Null()]), { maxItems: ROOTS_PER_BATCH }),
	ledgerOffset: Natural,
	rootIndex: Natural,
	walk: Type.Union([Walk, Type.Null()]),
});
const Cursor = Compile(CursorSchema);

export type LedgerState = Static<typeof LedgerState>;
export type ReportCursor = Static<typeof CursorSchema>;
export type Walk = Static<typeof Walk>;

export function decodeCursor(token: string, parent: string, parentStamp: string): ReportCursor {
	try {
		const data = Buffer.from(token, "base64url");
		if (data.toString("base64url") !== token) throw new Error("noncanonical token");
		const value: unknown = JSON.parse(data.toString("utf8"));
		if (
			!Cursor.Check(value) ||
			value.parent !== parent ||
			value.parentStamp !== parentStamp ||
			value.states.length !== value.batch.length ||
			value.rootIndex > value.batch.length ||
			value.ledgerOffset > (value.ledgerFile?.size ?? 0) ||
			(value.walk && value.batch[value.rootIndex] !== value.walk.stack[0].name)
		)
			throw new Error("invalid state");
		return value;
	} catch {
		throw new Error("scratch report cursor is invalid or its parent changed; start a new observation");
	}
}

export function inode(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}`;
}

function version(stat: BigIntStats): string {
	return `${inode(stat)}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function directoryStamp(path: string): string {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isDirectory()) throw new Error(`scratch report: not a plain directory: ${path}`);
	return version(stat);
}

// ponytail: Node has no seekdir. Replay the directory prefix without statting or
// counting it. Require the same directory version and ordering across resumes.
export function openDirectoryAt(path: string, stamp: string, offset: number): ReturnType<typeof opendirSync> {
	if (directoryStamp(path) !== stamp)
		throw new Error(`scratch report directory changed: ${path}; start a new observation`);
	const dir = opendirSync(path);
	try {
		for (let i = 0; i < offset; i++) {
			if (!dir.readSync()) throw new Error(`scratch report cursor exceeds directory: ${path}`);
		}
		return dir;
	} catch (error) {
		dir.closeSync();
		throw error;
	}
}

/** Work on one root until the entry budget is spent. A directory-stack cursor holds its partial counters. */
export function walkPage(parent: string, walk: Walk, budget: number): number {
	let spent = 0;
	// Check every saved ancestor before accessing a descendant. A cursor never
	// grants permission to traverse through a changed directory or a link.
	let path = parent;
	for (const frame of walk.stack) {
		path = join(path, frame.name);
		if (directoryStamp(path) !== frame.stamp)
			throw new Error(`scratch report directory changed: ${path}; start a new observation`);
	}
	while (spent < budget && walk.stack.length > 0) {
		path = join(parent, ...walk.stack.map((frame) => frame.name));
		const frame = walk.stack[walk.stack.length - 1];
		const dir = openDirectoryAt(path, frame.stamp, frame.offset);
		try {
			while (spent < budget) {
				const entry = dir.readSync();
				if (!entry) {
					walk.stack.pop();
					break;
				}
				frame.offset++;
				spent++;
				walk.entries++;
				let stat: BigIntStats;
				try {
					stat = lstatSync(join(path, entry.name), { bigint: true });
				} catch {
					walk.truncated = true;
					continue;
				}
				walk.bytes += Number(stat.blocks) * 512;
				if (stat.isDirectory()) {
					walk.stack.push({ name: entry.name, offset: 0, stamp: version(stat) });
					break;
				}
			}
		} finally {
			dir.closeSync();
		}
		if (directoryStamp(path) !== frame.stamp)
			throw new Error(`scratch report directory changed: ${path}; start a new observation`);
	}
	return spent;
}
