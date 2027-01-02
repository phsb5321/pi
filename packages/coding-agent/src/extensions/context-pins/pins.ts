import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export const MAX_PINS = 20;
export const MAX_FILE_CHARS = 8_000;
export const MAX_TOTAL_CHARS = 24_000;

export interface Pin {
	path: string;
	note?: string;
}

export interface RenderedPin {
	path: string;
	note?: string;
	text: string;
}

export type AddPinResult = { ok: true; pins: Pin[] } | { ok: false; error: string };

/** Validate and normalize a raw path/note pair. Returns undefined for unusable paths. */
export function normalizePinInput(path: unknown, note?: unknown): Pin | undefined {
	if (typeof path !== "string") return undefined;
	const trimmedPath = path.trim();
	if (!trimmedPath) return undefined;
	const trimmedNote = typeof note === "string" ? note.trim() : "";
	return trimmedNote ? { path: trimmedPath, note: trimmedNote } : { path: trimmedPath };
}

/** Add a pin (or update the note of an existing path) without exceeding `maxPins`. */
export function addPin(pins: readonly Pin[], pin: Pin, maxPins = MAX_PINS): AddPinResult {
	const normalized = normalizePinInput(pin.path, pin.note);
	if (!normalized) return { ok: false, error: "Invalid pin path: path must be a non-empty string." };
	const existingIndex = pins.findIndex((item) => item.path === normalized.path);
	if (existingIndex !== -1) {
		const next = pins.map((item, index) => (index === existingIndex ? normalized : item));
		return { ok: true, pins: next };
	}
	if (pins.length >= maxPins) {
		return { ok: false, error: `Cannot pin more than ${maxPins} files in one session. Unpin one first.` };
	}
	return { ok: true, pins: [...pins, normalized] };
}

/** Remove the pin matching `path`. */
export function removePin(pins: readonly Pin[], path: unknown): { pins: Pin[]; removed: boolean } {
	const normalized = normalizePinInput(path);
	if (!normalized) return { pins: [...pins], removed: false };
	const next = pins.filter((item) => item.path !== normalized.path);
	return { pins: next, removed: next.length !== pins.length };
}

/** Restore pins from session branch entries, keeping the LAST matching custom entry. */
export function pinsFromBranch(entries: readonly unknown[], maxPins = MAX_PINS): Pin[] {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
		if (entry?.type !== "custom" || entry.customType !== "context-pins") continue;
		const raw = (entry.data as { pins?: unknown } | undefined)?.pins;
		if (!Array.isArray(raw)) return [];
		const restored: Pin[] = [];
		for (const item of raw) {
			const pin = normalizePinInput((item as Pin | undefined)?.path, (item as Pin | undefined)?.note);
			if (pin && !restored.some((existing) => existing.path === pin.path)) restored.push(pin);
			if (restored.length >= maxPins) break;
		}
		return restored;
	}
	return [];
}

/** Render the inner markdown body for the `<pinned_files>` prompt section. */
export function renderPinsSection(items: readonly RenderedPin[]): string {
	const lines = ["User-pinned context files for this session:"];
	for (const item of items) {
		lines.push("", `### ${item.path}`);
		if (item.note) lines.push(`Note: ${item.note}`);
		lines.push(item.text);
	}
	return lines.join("\n");
}

async function readOnePin(pin: Pin, cwd: string, maxChars: number): Promise<string> {
	try {
		const raw = await readFile(resolve(cwd, pin.path), "utf8");
		return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n[truncated]` : raw;
	} catch {
		return `[file unavailable: ${pin.path}]`;
	}
}

/** Read pinned files under per-file and total character budgets without throwing. */
export async function readPinnedFiles(
	pins: readonly Pin[],
	cwd: string,
	maxFileChars = MAX_FILE_CHARS,
	maxTotalChars = MAX_TOTAL_CHARS,
): Promise<RenderedPin[]> {
	const rendered: RenderedPin[] = [];
	let remaining = maxTotalChars;
	for (const pin of pins) {
		const allowance = Math.min(maxFileChars, remaining);
		if (allowance <= 0) break;
		const text = await readOnePin(pin, cwd, allowance);
		remaining = Math.max(0, remaining - text.length);
		rendered.push({ path: pin.path, note: pin.note, text });
	}
	return rendered;
}
