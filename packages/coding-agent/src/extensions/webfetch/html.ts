/**
 * Lightweight, dependency-free HTML to Markdown / plain text conversion.
 */

const NAMED_ENTITIES: ReadonlyArray<readonly [RegExp, string]> = [
	[/&nbsp;/gi, " "],
	[/&amp;/gi, "&"],
	[/&lt;/gi, "<"],
	[/&gt;/gi, ">"],
	[/&quot;/gi, '"'],
	[/&apos;|&#39;/gi, "'"],
	[/&mdash;/gi, "—"],
	[/&ndash;/gi, "–"],
	[/&hellip;/gi, "…"],
];

function fromCodePointSafe(radix: 16 | 10) {
	return (_m: string, raw: string): string => {
		try {
			return String.fromCodePoint(Number.parseInt(raw, radix));
		} catch {
			return "";
		}
	};
}

function decodeEntities(input: string): string {
	let output = input.replace(/&#x([0-9a-f]+);?/gi, fromCodePointSafe(16)).replace(/&#(\d+);?/g, fromCodePointSafe(10));
	for (const [pattern, replacement] of NAMED_ENTITIES) {
		output = output.replace(pattern, replacement);
	}
	return output;
}

function stripTags(inner: string): string {
	return inner.replace(/<[^>]+>/g, "");
}

function plainText(inner: string): string {
	return stripTags(inner).trim();
}

function cleanPreHtml(inner: string): string {
	return decodeEntities(stripTags(inner.replace(/<br\s*\/?>/gi, "\n"))).replace(/^\n+|\n+$/g, "");
}

function normalizeWhitespace(text: string): string {
	return text
		.split("\n")
		.map((line) => line.replace(/[ \t]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Strips scripts, styles, noscript, and comments before HTML conversion. */
export function sanitizeHtml(html: string): string {
	return html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
		.replace(/<(script|style|noscript)\b[^>]*\/?>/gi, "");
}

function replacePreBlocks(text: string, render: (code: string) => string): string {
	return text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => render(cleanPreHtml(inner)));
}

function renderLinks(text: string, baseUrl?: string): string {
	return text.replace(
		/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi,
		(_m, doubleQ: string, singleQ: string, bare: string, inner: string) => {
			const href = (doubleQ ?? singleQ ?? bare ?? "").trim();
			const label = plainText(inner);
			if (!href || /^javascript:/i.test(href)) return label;
			let resolved = href;
			if (baseUrl) {
				try {
					resolved = new URL(href, baseUrl).toString();
				} catch {
					resolved = href;
				}
			}
			return label ? `[${label}](${resolved})` : `[${resolved}](${resolved})`;
		},
	);
}

function applyMarkdownInline(text: string): string {
	return text
		.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_m, inner: string) => {
			const clean = plainText(inner);
			return clean ? ` \`${clean}\` ` : "";
		})
		.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
			return `\n\n${"#".repeat(Number(level))} ${plainText(inner)}\n\n`;
		})
		.replace(/<(strong|b)\b[^>]*>/gi, "**")
		.replace(/<\/(strong|b)\s*>/gi, "**")
		.replace(/<(em|i)\b[^>]*>/gi, "*")
		.replace(/<\/(em|i)\s*>/gi, "*");
}

/** Converts HTML into lightweight, readable Markdown without external dependencies. */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
	const preBlocks: string[] = [];
	let text = sanitizeHtml(html).replace(/<(head|nav|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

	// Preserve <pre> blocks via placeholders so formatting isn't collapsed.
	text = replacePreBlocks(text, (code) => {
		const safeCode = code.replace(/```/g, "```​");
		const index = preBlocks.push(`\`\`\`\n${safeCode}\n\`\`\``) - 1;
		return `\n\n@@WEBFETCH_PRE_${index}@@\n\n`;
	});

	text = applyMarkdownInline(text);
	text = renderLinks(text, baseUrl);
	text = text
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<\/li\s*>/gi, "\n")
		.replace(/<\/(ul|ol)\s*>/gi, "\n")
		.replace(/<t[dh]\b[^>]*>/gi, " | ")
		.replace(/<\/tr\s*>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(
			/<\/?(p|div|section|article|header|main|aside|figure|figcaption|blockquote|ul|ol|table|thead|tbody|hr)\b[^>]*>/gi,
			"\n\n",
		);

	return normalizeWhitespace(decodeEntities(stripTags(text)))
		.replace(/@@WEBFETCH_PRE_(\d+)@@/g, (_m, idx: string) => preBlocks[Number(idx)] ?? "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Converts HTML into plain text with block newlines and decoded entities. */
export function htmlToText(html: string): string {
	let text = sanitizeHtml(html).replace(/<(head|nav)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
	text = replacePreBlocks(text, (code) => `\n${code}\n`);
	text = text
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|section|article|h[1-6]|ul|ol|tr|blockquote)>/gi, "\n\n")
		.replace(/<h([1-6])\b[^>]*>/gi, "\n\n");
	return normalizeWhitespace(decodeEntities(stripTags(text)));
}
