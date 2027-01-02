/**
 * Secret pattern scanner used as a last-resort guard before writing cassettes to disk.
 * Ported from OpenCode's `redaction/secrets.ts` without Effect Schema.
 */

export interface SecretFinding {
	readonly path: string;
	readonly reason: string;
}

/** Known credential token patterns (used for both scrubbing and write-time leak detection). */
export const SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
	{ label: "bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i },
	{ label: "API key", pattern: /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{20,}\b/ },
	{ label: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
	{ label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
	{ label: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
	{ label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
	{ label: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

const ENV_SECRET_NAMES = /(?:API|AUTH|BEARER|CREDENTIAL|KEY|PASSWORD|SECRET|TOKEN)/i;
const SAFE_ENV_VALUES = new Set(["fixture", "test", "test-key"]);

function envSecrets(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
	const result: Array<{ name: string; value: string }> = [];
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || !ENV_SECRET_NAMES.test(name) || value.length < 12 || SAFE_ENV_VALUES.has(value.toLowerCase())) {
			continue;
		}
		result.push({ name, value });
	}
	return result;
}

function pathFor(base: string, key: string): string {
	return base ? `${base}.${key}` : key;
}

function stringEntries(value: unknown, base = ""): Array<{ path: string; value: string }> {
	if (typeof value === "string") return [{ path: base, value }];
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => stringEntries(item, `${base}[${index}]`));
	}
	if (value && typeof value === "object") {
		return Object.entries(value).flatMap(([key, child]) => stringEntries(child, pathFor(base, key)));
	}
	return [];
}

/** Finds remaining token patterns or environment secret values inside a JSON-serializable value. */
export function secretFindings(value: unknown): ReadonlyArray<SecretFinding> {
	const environment = envSecrets();
	return stringEntries(value).flatMap((entry) => [
		...SECRET_PATTERNS.filter((item) => item.pattern.test(entry.value)).map((item) => ({
			path: entry.path,
			reason: item.label,
		})),
		...environment
			.filter((item) => entry.value.includes(item.value))
			.map((item) => ({ path: entry.path, reason: `environment secret ${item.name}` })),
	]);
}
