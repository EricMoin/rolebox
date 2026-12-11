import { isIPv4, isIPv6 } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { createSubLogger } from "../logger.ts";
import { err, ok, type Result } from "../utils/result.ts";

const log = createSubLogger("web:ssrf");

/** Pattern for common internal hostnames. */
const INTERNAL_HOSTNAME_RE = /^(.*\.)?(local|internal)$/i;

const LOCALHOST_RE = /^localhost$/i;

/** Structured, terminal HTTP request failures. */
export type WebRequestErrorCode =
  | "blocked-url"
  | "invalid-redirect"
  | "redirect-limit"
  | "unsupported-redirect-scheme";

export class WebRequestSecurityError extends Error {
  readonly code: WebRequestErrorCode;

  constructor(code: WebRequestErrorCode, message: string) {
    super(message);
    this.name = "WebRequestSecurityError";
    this.code = code;
  }
}

/** Blocked IPv4 ranges (RFC 1918/6598, loopback, link-local, test/docs, multicast/reserved). */
const BLOCKED_IPV4_CIDRS: Array<[number[], number]> = [
  [[0, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[127, 0, 0, 0], 8],
  [[169, 254, 0, 0], 16],
  [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 88, 99, 0], 24],
  [[192, 168, 0, 0], 16],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 4],
  [[240, 0, 0, 0], 4],
];

function ipv4ToNumber(ip: string): number | null {
  if (!isIPv4(ip)) return null;
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function inIpv4Range(value: number, base: number[], prefix: number): boolean {
  const baseValue = ipv4ToNumber(base.join("."));
  if (baseValue === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const value = ipv4ToNumber(ip);
  if (value === null) return false;
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Range(value, base, prefix));
}

/**
 * Parse an IPv6 literal (without URL brackets) into its eight 16-bit groups.
 * Returns null when the text is not a valid IPv6 address.
 */
function parseIpv6(input: string): number[] | null {
  let raw = input;
  if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);
  if (raw === "" || !raw.includes(":")) return null;
  // Zone ids are not valid in a fetchable URL host.
  if (raw.includes("%")) return null;

  let tailGroups: number[] = [];
  const lastColon = raw.lastIndexOf(":");
  const tail = raw.slice(lastColon + 1);
  if (tail.includes(".")) {
    // Embedded dotted IPv4 occupies the last two groups.
    if (!isIPv4(tail)) return null;
    const parts = tail.split(".").map((p) => Number(p));
    tailGroups = [(parts[0]! << 8) | parts[1]!, (parts[2]! << 8) | parts[3]!];
    raw = raw.slice(0, lastColon + 1) + "0:0";
    if (raw.endsWith(":0:0")) {
      // keep the marker groups; they will be replaced below
    }
  }

  const doubleIdx = raw.indexOf("::");
  let groupsText: string[];
  if (doubleIdx !== -1) {
    if (raw.indexOf("::", doubleIdx + 1) !== -1) return null;
    const left = raw.slice(0, doubleIdx);
    const right = raw.slice(doubleIdx + 2);
    const leftParts = left === "" ? [] : left.split(":");
    const rightParts = right === "" ? [] : right.split(":");
    if (leftParts.some((p) => p === "") || rightParts.some((p) => p === "")) return null;
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 1) return null;
    groupsText = [...leftParts, ...Array(missing).fill("0"), ...rightParts];
  } else {
    groupsText = raw.split(":");
    if (groupsText.length !== 8 || groupsText.some((g) => g === "")) return null;
  }
  if (groupsText.length !== 8) return null;
  const groups = groupsText.map((g) => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return Number.NaN;
    return parseInt(g, 16);
  });
  if (groups.some((g) => !Number.isFinite(g))) return null;
  if (tailGroups.length === 2) {
    // Replace the trailing two groups with the embedded IPv4 value.
    groups[6] = tailGroups[0]!;
    groups[7] = tailGroups[1]!;
  }
  return groups;
}

function embeddedIpv4(groups: number[]): string {
  const g6 = groups[6]!;
  const g7 = groups[7]!;
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
}

function isPrivateIpv6(groups: number[]): boolean {
  if (groups.length !== 8) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0] = groups;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // ::/96 (unspecified, loopback and IPv4-compatible)
  if (firstFiveZero && g5 === 0) return true;
  // ::ffff:0:0/96 — IPv4-mapped; only private embedded addresses are refused.
  if (firstFiveZero && g5 === 0xffff) return isPrivateIpv4(embeddedIpv4(groups));
  // 64:ff9b::/96 NAT64 — conservatively refused.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // 100::/64 discard-only
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2001:db8::/32 documentation
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 2001:10::/28 ORCHID
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return true;
  // 2001::/32 Teredo
  if (g0 === 0x2001 && g1 === 0) return true;
  // fc00::/7 unique local
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 site-local
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Whether an IP literal (IPv4 or IPv6, brackets allowed) is private, loopback,
 * link-local or otherwise special. Non-IP strings are not private.
 */
function isPrivateIp(host: string): boolean {
  const raw = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIPv4(raw)) return isPrivateIpv4(raw);
  if (isIPv6(raw)) {
    const groups = parseIpv6(raw);
    if (groups === null) return true; // An IP literal we cannot classify is not a public target.
    return isPrivateIpv6(groups);
  }
  return false;
}

function isInternalHostname(host: string): boolean {
  if (LOCALHOST_RE.test(host)) return true;
  if (INTERNAL_HOSTNAME_RE.test(host)) return true;
  return false;
}

/** The URL without credentials, query or fragment, for log fields and messages. */
function displayUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[invalid url]";
  }
}

/**
 * Validate a URL to protect against Server-Side Request Forgery (SSRF) attacks.
 *
 * Rejects:
 * - Non-http/https protocols (file://, ftp://, data:, javascript:, etc.)
 * - Private/loopback/link-local/special IP literals (full IPv4 and IPv6 ranges)
 * - Internal hostnames (localhost, *.local, *.internal)
 *
 * @param url - The URL to validate.
 * @returns `ok()` if the URL is safe, or `err(reason)` describing why it was rejected.
 */
export function validateUrl(url: string): Result<void, string> {
  if (!url || typeof url !== "string") {
    return err("URL must be a non-empty string");
  }

  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return err("URL must be a non-empty string");
  }

  const protocolMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!protocolMatch) {
    return err("URL is missing a protocol scheme");
  }

  const protocol = protocolMatch[1].toLowerCase();
  if (protocol !== "http" && protocol !== "https") {
    log.debug(`Rejected non-http protocol: ${protocol}://`);
    return err(`Protocol '${protocol}:' is not allowed. Only http: and https: are permitted`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return err("URL is malformed and cannot be parsed");
  }

  const host = parsed.hostname;
  if (!host || host.length === 0) {
    return err("URL has no hostname");
  }

  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIPv6(bareHost) || host.startsWith("[")) {
    if (!isIPv6(bareHost)) return err("URL is malformed and cannot be parsed");
  }

  if (isInternalHostname(host)) {
    log.debug(`Rejected internal hostname: ${host}`);
    return err(`Hostname '${host}' resolves to an internal or local-only address`);
  }

  if (isPrivateIp(host)) {
    log.debug(`Rejected private IP: ${host}`);
    return err(`IP address '${host}' is a private, loopback, or link-local address`);
  }

  log.debug("URL validated", { url: displayUrl(trimmed) });
  return ok();
}

// ── DNS preflight ────────────────────────────────────────────────────────────

export type SsrfResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

let resolverOverride: SsrfResolver | null = null;

/** Test seam: inject a DNS resolver, or pass null to restore the real lookup. */
export function __configureSsrfResolverForTests(resolver: SsrfResolver | null): void {
  resolverOverride = resolver;
}

/**
 * Validate a URL and check every address its hostname resolves to.
 *
 * Resolution failure is fail-open: without an address there is nothing to
 * connect to, and a transient resolver outage must not turn every public fetch
 * into an SSRF refusal. This is a pre-connection check; the runtime resolves
 * the name again when connecting (a DNS-rebinding TOCTOU residual).
 */
export async function validateResolvedUrl(url: string): Promise<Result<void, string>> {
  const literal = validateUrl(url);
  if (!literal.ok) return literal;

  const parsed = new URL(url.trim());
  const host = parsed.hostname;
  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIPv4(bareHost) || isIPv6(bareHost)) return ok();

  const resolver = resolverOverride ?? ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolver(host);
  } catch (error) {
    log.debug("DNS preflight failed; leaving connection failure to fetch", {
      host,
      error: error instanceof Error ? error.message : String(error),
    });
    return ok();
  }

  for (const entry of addresses) {
    if (entry && typeof entry.address === "string" && isPrivateIp(entry.address)) {
      return err(`Hostname '${host}' resolves to a private, loopback, or link-local address`);
    }
  }
  return ok();
}
