/**
 * Loopback-by-default gate for `browse_open` CDP attachment.
 *
 * `connectOverCDP` reuses the existing browser context, so cookies/logins of a
 * local Chromium are exposed. Attaching to an arbitrary endpoint is refused
 * unless the endpoint uses ws/wss/http(s) and is loopback, or the caller
 * explicitly opts into a remote endpoint with `allow_remote: true`.
 */

import { isIP } from "node:net";
import { browseError } from "./types.ts";

function isIpv4Loopback(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => /^\d+$/.test(part) && Number(part) <= 255) && parts[0] === "127";
}

function isIpv6Loopback(host: string): boolean {
  if (isIP(host) !== 6) return false;
  const lower = host.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice(7);
    if (isIpv4Loopback(tail)) return true;
    const mapped = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (mapped !== null) {
      const high = Number.parseInt(mapped[1]!, 16);
      const low = Number.parseInt(mapped[2]!, 16);
      const dotted = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
      return isIpv4Loopback(dotted);
    }
    return false;
  }
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
  const halves = lower.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0) return false;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return false;
  for (let i = 0; i < 7; i++) {
    if (parseInt(groups[i]!, 16) !== 0) return false;
  }
  return parseInt(groups[7]!, 16) === 1;
}

/** Strict loopback check covering localhost, 127.0.0.0/8, ::1 and IPv4-mapped IPv6 loopback. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "localhost.") return true;
  return isIpv4Loopback(normalized) || isIpv6Loopback(normalized);
}

/** Validate and normalize a CDP endpoint URL; refuse non-ws/http(s) and non-loopback hosts by default. */
export function validateCdpUrl(value: string, allowRemote = false): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw browseError(
      "invalid_arguments",
      `the cdp_url "${trimmed}" is not a valid URL`,
      "Pass a ws, wss, http or https CDP endpoint URL.",
    );
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw browseError(
      "invalid_arguments",
      `the cdp_url uses the ${parsed.protocol} scheme`,
      "Pass a ws, wss, http or https CDP endpoint URL.",
    );
  }
  if (parsed.hostname === "") {
    throw browseError(
      "invalid_arguments",
      `the cdp_url "${trimmed}" has no host`,
      "Pass a ws, wss, http or https CDP endpoint URL with a host.",
    );
  }
  if (!allowRemote && !isLoopbackHost(parsed.hostname)) {
    throw browseError(
      "invalid_arguments",
      `the cdp_url host "${parsed.hostname}" is not loopback`,
      "Use a loopback CDP endpoint, or pass allow_remote=true to opt into a remote endpoint.",
    );
  }
  return trimmed;
}
