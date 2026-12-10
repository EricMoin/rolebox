/**
 * Role specifier parsing/formatting.
 *
 * A specifier is `[registry:]<roleId>[@version]`, e.g.
 *   "software-architect"          → roleId="software-architect"
 *   "software-architect@1.0.0"    → roleId="software-architect", version="1.0.0"
 *   "my-registry:custom-role"     → registry="my-registry", roleId="custom-role"
 *   "my-registry:role@2.0.0"      → registry="my-registry", roleId="role", version="2.0.0"
 *
 * It lives in its own module so every command parses and prints specifiers the
 * same way; `commands/install.ts` re-exports `parseRoleSpec` for callers (and
 * tests) that historically imported it from there.
 */

import { escapeForDisplay, redactCredentialsInText, redactUrlForDisplay } from "./display-safety.ts";

export interface RoleSpec {
  roleId: string;
  registry?: string;
  version?: string;
}

export function parseRoleSpec(spec: string): RoleSpec {
  let remaining = spec;
  let registry: string | undefined;
  let version: string | undefined;

  const colonIdx = remaining.indexOf(":");
  if (colonIdx !== -1) {
    registry = remaining.slice(0, colonIdx);
    remaining = remaining.slice(colonIdx + 1);
  }

  const atIdx = remaining.lastIndexOf("@");
  if (atIdx !== -1) {
    version = remaining.slice(atIdx + 1);
    remaining = remaining.slice(0, atIdx);
  }

  return { roleId: remaining, registry, version };
}

/** Render a specifier, omitting whichever parts are absent. */
export function formatRoleSpec(spec: RoleSpec): string {
  const registry = spec.registry ? `${spec.registry}:` : "";
  const version = spec.version ? `@${spec.version}` : "";
  return `${registry}${spec.roleId}${version}`;
}

/**
 * Display form of one parsed spec field.
 *
 * A spec can look like a URL (`https://user:secret@host/repo`). Parsing splits
 * it at the first colon and last `@`, so the piece printed by an error message
 * may be only a fragment of the userinfo (`//user:secret`) — a standalone URL
 * regex can no longer see the credential. When the original spec contains
 * URL/credential material, show the whole redacted spec instead of the raw
 * fragment; ordinary specs keep their exact field-level message.
 */
export function displayRoleSpecPart(spec: string, part: string): string {
  // A URL's scheme is the parsed `registry` field of a URL-shaped spec; it is
  // not userinfo, so keep the historical field-level error wording for it.
  if (part !== "" && (spec.startsWith(`${part}:/`) || spec.startsWith(`${part}:\\`))) {
    return escapeForDisplay(part);
  }
  const safeSpec = escapeForDisplay(spec);
  const specIsSafe =
    redactCredentialsInText(spec) === spec && redactUrlForDisplay(spec) === safeSpec;
  return specIsSafe ? escapeForDisplay(part) : safeSpec;
}
