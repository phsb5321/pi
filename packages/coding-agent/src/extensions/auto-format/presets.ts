/** Built-in formatter presets and their argv builders. */

export interface BuiltinFormatter {
	id: string;
	extensions: readonly string[];
	command: (filePath: string) => string[];
}

export const BUILTIN_FORMATTERS: readonly BuiltinFormatter[] = [
	{
		id: "biome",
		extensions: [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json", ".jsonc"],
		command: (filePath) => ["biome", "format", "--write", filePath],
	},
	{
		id: "ruff",
		extensions: [".py", ".pyi"],
		command: (filePath) => ["ruff", "format", filePath],
	},
	{
		id: "black",
		extensions: [".py"],
		command: (filePath) => ["black", "--quiet", filePath],
	},
	{
		id: "clang-format",
		extensions: [".c", ".h", ".cpp", ".hpp", ".cc"],
		command: (filePath) => ["clang-format", "-i", filePath],
	},
	{
		id: "gofmt",
		extensions: [".go"],
		command: (filePath) => ["gofmt", "-w", filePath],
	},
	{
		id: "rustfmt",
		extensions: [".rs"],
		command: (filePath) => ["rustfmt", "--edition", "2021", filePath],
	},
	{
		id: "shfmt",
		extensions: [".sh", ".bash"],
		command: (filePath) => ["shfmt", "-w", filePath],
	},
	{
		id: "prettier",
		extensions: [".ts", ".tsx", ".js", ".jsx", ".json", ".css", ".md", ".html", ".yaml", ".yml"],
		command: (filePath) => ["prettier", "--write", filePath],
	},
];

/** Default precedence order for built-in formatters. */
export const DEFAULT_FORMATTER_ORDER = [
	"biome",
	"ruff",
	"clang-format",
	"gofmt",
	"rustfmt",
	"shfmt",
	"prettier",
	"black",
] as const;
