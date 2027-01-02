/**
 * SSRF protections: URL scheme/host/IP validation, DNS resolution checks, and redirect targets.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import type { ValidatedTarget, WebFetchOptions } from "./types.ts";

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "0.0.0.0", "::1", "::"]);

const IPV4_BLOCKED_BLOCKS: ReadonlyArray<readonly [string, number]> = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

type LookupRecord = string | { address: string; family?: number };

function ipv4ToInt(ip: string): number {
	const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
	return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0) >>> 0;
}

function isIpv4InCidr(ip: string, cidrBase: string, prefix: number): boolean {
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	return (ipv4ToInt(ip) & mask) === (ipv4ToInt(cidrBase) & mask);
}

function normalizeIp(rawAddress: string): string {
	let address = rawAddress.trim();
	const zoneIndex = address.indexOf("%");
	if (zoneIndex !== -1) address = address.slice(0, zoneIndex);
	if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
	return address;
}

function mappedIpv4FromHex(address: string): string | undefined {
	const hexPart = address.toLowerCase().slice("::ffff:".length);
	const groups = hexPart.split(":");
	if (groups.length !== 2 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
	const value = ((Number.parseInt(groups[0], 16) << 16) | Number.parseInt(groups[1], 16)) >>> 0;
	return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

function isPrivateIpv6(lower: string): boolean {
	if (lower === "::" || lower === "::1") return true;
	const hextets = lower.split(":").map((part) => Number.parseInt(part || "0", 16));
	const first = hextets[0];
	if ((first & 0xfe00) === 0xfc00) return true; // Unique local fc00::/7
	if ((first & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
	if ((first & 0xff00) === 0xff00) return true; // Multicast ff00::/8
	if (first === 0x2001 && (hextets[1] & 0xffff) === 0x0db8) return true; // Documentation 2001:db8::/32
	return lower.startsWith("64:ff9b:1:") || lower.startsWith("100::");
}

/** Returns true if the IP address is loopback, private, link-local, reserved, or otherwise non-public. */
export function isPrivateOrReservedIp(rawAddress: string): boolean {
	const address = normalizeIp(rawAddress);
	const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped) return isPrivateOrReservedIp(mapped[1]);
	if (address.toLowerCase().startsWith("::ffff:")) {
		const dotted = mappedIpv4FromHex(address);
		if (dotted) return isPrivateOrReservedIp(dotted);
	}

	const family = net.isIP(address);
	if (family === 4) {
		return IPV4_BLOCKED_BLOCKS.some(([base, prefix]) => isIpv4InCidr(address, base, prefix));
	}
	if (family === 6) return isPrivateIpv6(address.toLowerCase());
	return false;
}

/** Validates scheme and hostname (without DNS resolution). Throws on unsafe targets. */
export function assertSafeUrlShape(rawUrl: string): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: ${rawUrl}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Unsupported URL scheme "${url.protocol}". Only http: and https: URLs are allowed.`);
	}
	const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
		throw new Error(`Blocked hostname "${hostname}": localhost and loopback addresses are not allowed.`);
	}
	if (net.isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname)) {
		throw new Error(
			`Blocked IP address "${hostname}": private, loopback, link-local, and reserved IPs are not allowed.`,
		);
	}
	return url;
}

async function defaultLookup(host: string): Promise<readonly string[]> {
	const records = await dnsLookup(host, { all: true, verbatim: true });
	return records.map((r) => r.address);
}

function recordAddress(entry: LookupRecord): string {
	return typeof entry === "string" ? entry : entry.address;
}

/** Full SSRF check: URL shape + DNS A/AAAA resolution check (all returned addresses must be public). */
export async function validateWebFetchUrl(
	rawUrl: string,
	lookup?: WebFetchOptions["lookup"],
): Promise<ValidatedTarget> {
	const url = assertSafeUrlShape(rawUrl);
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	if (net.isIP(hostname) !== 0) {
		// Literal public IP already validated in assertSafeUrlShape.
		return { url };
	}

	let records: readonly LookupRecord[];
	try {
		records = await (lookup ?? defaultLookup)(hostname);
	} catch (error) {
		throw new Error(`DNS lookup failed for "${hostname}": ${error instanceof Error ? error.message : String(error)}`);
	}
	const addresses = records.map(recordAddress);
	if (addresses.length === 0) {
		throw new Error(`DNS lookup for "${hostname}" returned no addresses.`);
	}
	for (const address of addresses) {
		if (isPrivateOrReservedIp(address)) {
			throw new Error(`Blocked DNS resolution for "${hostname}": resolved to non-public address ${address}.`);
		}
	}
	return { url };
}

export type RedirectHopResult =
	| { readonly kind: "follow"; readonly nextUrl: URL; readonly nextRaw: string }
	| { readonly kind: "missing-location" }
	| { readonly kind: "too-many"; readonly maxRedirects: number }
	| { readonly kind: "blocked"; readonly nextRaw: string; readonly message: string };

/** Validates and resolves a redirect target URL (SSRF checked before following). */
export async function checkRedirectTarget(
	response: Response,
	currentUrl: URL,
	redirects: number,
	lookup?: WebFetchOptions["lookup"],
): Promise<RedirectHopResult> {
	if (!REDIRECT_STATUSES.has(response.status)) return { kind: "missing-location" };
	const location = response.headers.get("location");
	if (!location) return { kind: "missing-location" };

	// Drain/cancel redirect body so connections aren't leaked.
	try {
		await response.body?.cancel();
	} catch {
		// Ignore body cancel failure.
	}
	if (redirects >= MAX_REDIRECTS) {
		return { kind: "too-many", maxRedirects: MAX_REDIRECTS };
	}

	const nextRaw = new URL(location, currentUrl).toString();
	try {
		const { url } = await validateWebFetchUrl(nextRaw, lookup);
		return { kind: "follow", nextUrl: url, nextRaw };
	} catch (error) {
		return { kind: "blocked", nextRaw, message: error instanceof Error ? error.message : String(error) };
	}
}
