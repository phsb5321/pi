/** The language servers tried when the host configures none. */

import type { LspServerConfig } from "./client.ts";

/**
 * Each is started on the first file it covers and skipped for the rest of the session when its
 * command is not installed, so an unused entry costs one failed spawn.
 */
export const DEFAULT_SERVERS: readonly LspServerConfig[] = [
	{
		id: "typescript",
		command: "typescript-language-server",
		args: ["--stdio"],
		extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
	},
	{ id: "pyright", command: "pyright-langserver", args: ["--stdio"], extensions: [".py", ".pyi"] },
	{ id: "rust-analyzer", command: "rust-analyzer", extensions: [".rs"] },
	{ id: "gopls", command: "gopls", extensions: [".go"] },
	{ id: "clangd", command: "clangd", extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"] },
];
