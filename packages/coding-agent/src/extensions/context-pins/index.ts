/**
 * Opt-in `context-pins` extension: pin specific files into every agent turn's prompt.
 *
 * Enable prompt injection with `--context-pins` (plus `--tools pin_context,unpin_context,list_context_pins`
 * or `setActiveTools` to activate the tools, which stay inactive by default). `/pin`, `/unpin`, and
 * `/pins` work as slash commands regardless of the flag; pins are persisted via custom session entries.
 */

import { Type } from "typebox";
import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import {
	addPin,
	MAX_PINS,
	normalizePinInput,
	type Pin,
	pinsFromBranch,
	readPinnedFiles,
	removePin,
	renderPinsSection,
} from "./pins.ts";

export interface ContextPinsOptions {
	/** Override cwd used to resolve relative pinned file paths. Defaults to `process.cwd()`. */
	cwd?: string;
}

export {
	addPin,
	MAX_FILE_CHARS,
	MAX_PINS,
	MAX_TOTAL_CHARS,
	normalizePinInput,
	type Pin,
	pinsFromBranch,
	readPinnedFiles,
	removePin,
	renderPinsSection,
} from "./pins.ts";

const PinParams = Type.Object({
	path: Type.String({ description: "File path to pin (relative to cwd or absolute)" }),
	note: Type.Optional(Type.String({ description: "Optional note explaining why this file matters" })),
});

const UnpinParams = Type.Object({
	path: Type.String({ description: "File path to unpin" }),
});

function textResult(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError: true } : {}) };
}

function formatPinList(pins: readonly Pin[]): string {
	if (pins.length === 0) return "No context pins for this session.";
	const items = pins.map((pin, i) => `${i + 1}. ${pin.path}${pin.note ? ` — ${pin.note}` : ""}`).join("\n");
	return `Context pins (${pins.length}/${MAX_PINS}):\n${items}`;
}

function notify(ctx: { ui?: { notify?: (msg: string, type?: "info" | "warning" | "error") => void } }, msg: string) {
	ctx.ui?.notify?.(msg, "info");
}

export function createContextPinsExtension(options: ContextPinsOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on?.("session_before_unload", () => undefined);
		let pins: Pin[] = [];
		const cwd = () => options.cwd ?? process.cwd();

		pi.registerFlag("context-pins", {
			description: "Inject pinned files into the system prompt on each turn",
			type: "boolean",
		});

		const persist = () => pi.appendEntry("context-pins", { pins: pins.map((p) => ({ ...p })) });

		const applyAdd = (rawPath: unknown, rawNote?: unknown): { text: string; isError?: boolean } => {
			const pin = normalizePinInput(rawPath, rawNote);
			if (!pin) return { text: "Cannot pin: path must be a non-empty string.", isError: true };
			const result = addPin(pins, pin);
			if (!result.ok) return { text: result.error, isError: true };
			pins = result.pins;
			persist();
			return { text: `Pinned ${pin.path}${pin.note ? ` (${pin.note})` : ""}.` };
		};

		const applyRemove = (rawPath: unknown): { text: string; isError?: boolean } => {
			if (!normalizePinInput(rawPath))
				return { text: "Cannot unpin: path must be a non-empty string.", isError: true };
			const result = removePin(pins, rawPath);
			if (!result.removed) return { text: `Pin not found for ${String(rawPath).trim()}.`, isError: true };
			pins = result.pins;
			persist();
			return { text: `Unpinned ${String(rawPath).trim()}.` };
		};

		pi.registerTool({
			name: "pin_context",
			label: "Pin Context File",
			description: "Pin a file into session context (max 20 pins). Requires --context-pins to enter the prompt.",
			parameters: PinParams,
			defaultActive: false,
			execute: async (_id, params) => {
				const res = applyAdd(params.path, params.note);
				return textResult(res.text, res.isError);
			},
		});

		pi.registerTool({
			name: "unpin_context",
			label: "Unpin Context File",
			description: "Remove a previously pinned context file.",
			parameters: UnpinParams,
			defaultActive: false,
			execute: async (_id, params) => {
				const res = applyRemove(params.path);
				return textResult(res.text, res.isError);
			},
		});

		pi.registerTool({
			name: "list_context_pins",
			label: "List Context Pins",
			description: "List all context pins for this session.",
			parameters: Type.Object({}),
			defaultActive: false,
			execute: async () => textResult(formatPinList(pins)),
		});

		pi.registerCommand("pin", {
			description: "Pin a file: /pin <path> [note]",
			handler: async (args, ctx) => {
				const trimmed = args.trim();
				const space = trimmed.search(/\s/);
				const rawPath = space === -1 ? trimmed : trimmed.slice(0, space);
				const note = space === -1 ? undefined : trimmed.slice(space + 1).trim();
				notify(ctx, applyAdd(rawPath, note).text);
			},
		});

		pi.registerCommand("unpin", {
			description: "Unpin a file: /unpin <path>",
			handler: async (args, ctx) => {
				notify(ctx, applyRemove(args.trim()).text);
			},
		});

		pi.registerCommand("pins", {
			description: "List context pins for this session",
			handler: async (_args, ctx) => {
				notify(ctx, formatPinList(pins));
			},
		});

		pi.on("session_start", (_event, ctx) => {
			pins = pinsFromBranch(ctx.sessionManager.getBranch());
		});

		pi.on("before_agent_start", async (event) => {
			if (pi.getFlag("context-pins") !== true || pins.length === 0) return undefined;
			const rendered = await readPinnedFiles(pins, cwd());
			event.systemPromptOptions.sections.pinned_files = renderPinsSection(rendered);
			return undefined;
		});
	};
}

export default createContextPinsExtension();
