/** File extension to LSP language id, the name servers expect in `textDocument/didOpen`. */

import { extname } from "node:path";

const LANGUAGE_IDS: Record<string, string> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "typescriptreact",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".jsx": "javascriptreact",
	".py": "python",
	".pyi": "python",
	".rs": "rust",
	".go": "go",
	".c": "c",
	".h": "c",
	".cc": "cpp",
	".cpp": "cpp",
	".cxx": "cpp",
	".hpp": "cpp",
	".hh": "cpp",
	".java": "java",
	".kt": "kotlin",
	".rb": "ruby",
	".php": "php",
	".cs": "csharp",
	".swift": "swift",
	".scala": "scala",
	".lua": "lua",
	".sh": "shellscript",
	".bash": "shellscript",
	".zsh": "shellscript",
	".json": "json",
	".jsonc": "jsonc",
	".yaml": "yaml",
	".yml": "yaml",
	".toml": "toml",
	".md": "markdown",
	".html": "html",
	".css": "css",
	".scss": "scss",
	".sql": "sql",
	".zig": "zig",
	".ex": "elixir",
	".exs": "elixir",
};

/** The language id for a path, or `plaintext` for an extension no id is known for. */
export function languageIdForPath(path: string): string {
	return LANGUAGE_IDS[extname(path).toLowerCase()] ?? "plaintext";
}
