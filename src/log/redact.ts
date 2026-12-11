// ── Last-line key-name redaction ────────────────────────────────────────────
//
// THE FIELD NAMES ARE THE RULE. Before a record leaves the pipeline, every
// field whose KEY names a credential is replaced with "[redacted]". The
// structure never changes: no key is added, removed or reordered, and only the
// VALUE of a matching key is exchanged, so a reader can still tell that the
// field was there and was withheld on purpose.
//
// WHY THIS STAGE MATCHES NAMES AND NOT VALUES
//   A value-shaped heuristic (looks like a JWT, looks like a UUID, high
//   entropy) cannot tell an attempt credential from an execution id, and
//   redacting the ids this log exists to carry would destroy the diagnostic
//   value of the whole pipeline. Name matching has no such ambiguity: a key
//   called `credential`, `accessToken` or `api_key` is a secret by contract,
//   and `executionId` is not.
//
// WHY CONTAINMENT RATHER THAN EQUALITY
//   Call sites spell the same secret in different shapes: `token`, `accessToken`,
//   `refresh_token`, `attemptCredential`, `apiKey`, `api_key`, `API_KEY`. An
//   equality rule against the listed words would miss every prefixed form — the
//   exact forms a credential actually travels under — so the comparison is made
//   on the key with its separators removed and case folded, and a key that
//   CONTAINS one of the sensitive terms is redacted. The cost of the wider rule
//   is a false positive (`tokenCount` is withheld too); the cost of the narrow
//   rule is a leaked credential. This stage deliberately pays the first.
//
// This is the LAST line, not the only one: the privacy rule (fields carry ids,
// states, reasons and counts only) is enforced at the call site and by the
// narrow LogFieldValue type in ./types.ts.

import type { LogFieldValue, LogFields } from "./types.ts";

/** What a withheld value is replaced with. */
export const REDACTED_VALUE = "[redacted]";

/**
 * The sensitive key terms, already in their comparison form: lowercase with
 * separators removed (`api_key` → `apikey`).
 */
export const SENSITIVE_KEY_TERMS: readonly string[] = [
  "credential",
  "token",
  "secret",
  "password",
  "passwd",
  "authorization",
  "apikey",
  "cookie",
  "bearer",
];

/** The comparison form of a key: lowercase, separators removed. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Credential-shaped query/fragment parameter names. This extends the field-key
 * terms with signed-URL vocabulary (`signature`, `sig`, `x-amz-*`, `x-goog-*`,
 * access keys), which is how URL credentials usually travel.
 */
const SENSITIVE_URL_PARAM_TERMS: readonly string[] = [
  ...SENSITIVE_KEY_TERMS,
  "signature",
  "sig",
  "privatekey",
  "accesskey",
  "sessionid",
  "jwt",
  "xamz",
  "xgoog",
];

/**
 * True when a URL parameter name names a credential. Matching is on the
 * normalized name, like {@link isSensitiveFieldKey}, with a few exact names
 * that would be too broad as substrings (`key`, `auth`).
 */
export function isSensitiveUrlParam(name: string): boolean {
  if (typeof name !== "string") return false;
  const normalized = normalizeKey(name);
  if (normalized.length === 0) return false;
  if (normalized === "key" || normalized === "sig" || normalized === "auth") return true;
  return SENSITIVE_URL_PARAM_TERMS.some((term) => normalized.includes(term));
}

/**
 * True when a URL carries credentials that must not be logged or disclosed:
 * userinfo (`user:pass@`), a credential-shaped query parameter, or implicit-flow
 * credentials in the fragment.
 */
export function hasUrlCredentials(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) return true;
  for (const key of parsed.searchParams.keys()) {
    if (isSensitiveUrlParam(key)) return true;
  }
  const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : "";
  if (hash.length > 0 && hash.includes("=")) {
    try {
      for (const key of new URLSearchParams(hash).keys()) {
        if (isSensitiveUrlParam(key)) return true;
      }
    } catch {
      // Not form-encoded; let the raw fallback below decide.
    }
  }
  return false;
}

/** Replace a sensitive query/fragment's credential-shaped values in place. */
function redactParamString(raw: string): string {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(raw);
  } catch {
    return raw;
  }
  const next = new URLSearchParams();
  let changed = false;
  for (const [name, value] of params.entries()) {
    if (isSensitiveUrlParam(name)) {
      next.append(name, REDACTED_VALUE);
      changed = true;
    } else {
      next.append(name, value);
    }
  }
  return changed ? next.toString() : raw;
}

/**
 * Redact credentials out of a URL while keeping the origin, path and
 * non-sensitive query parameters usable in logs: userinfo is removed and
 * credential-shaped query/fragment values become {@link REDACTED_VALUE}. A URL
 * without credentials is returned byte-for-byte unchanged.
 */
export function redactUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") return rawUrl;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // Malformed URL: fall back to conservative text patterns.
    return rawUrl
      .replace(/\/\/[^/@\s]+@/g, "//")
      .replace(/([?&](?:[^=&]*(?:token|secret|password|passwd|api[-_]?key|signature|credential|auth)[^=&]*)=)[^&#]*/gi, `$1${REDACTED_VALUE}`);
  }

  let changed = false;
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    parsed.username = "";
    parsed.password = "";
    changed = true;
  }
  if (parsed.search.length > 1) {
    const redactedSearch = redactParamString(parsed.search.slice(1));
    if (redactedSearch !== parsed.search.slice(1)) {
      parsed.search = redactedSearch;
      changed = true;
    }
  }
  if (parsed.hash.length > 1 && parsed.hash.includes("=")) {
    const redactedHash = redactParamString(parsed.hash.slice(1));
    if (redactedHash !== parsed.hash.slice(1)) {
      parsed.hash = redactedHash;
      changed = true;
    }
  }
  if (!changed) return rawUrl;
  // Keep the human-readable marker (not percent-encoded) in query/fragment.
  return parsed.toString().replaceAll(encodeURIComponent(REDACTED_VALUE), REDACTED_VALUE);
}

const EMBEDDED_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi;
const EMBEDDED_URL_TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

/**
 * URL-aware text redaction. Embedded URLs lose userinfo and have their
 * credential-shaped query values withheld, and free-text `Bearer`/`Basic`
 * header values are withheld. Ordinary prose and URLs without credentials are
 * left unchanged.
 */
export function redactText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const withUrls = text.replace(EMBEDDED_URL_PATTERN, (match) => {
    const trailing = match.match(EMBEDDED_URL_TRAILING_PUNCTUATION)?.[0] ?? "";
    const core = trailing.length > 0 ? match.slice(0, -trailing.length) : match;
    if (!hasUrlCredentials(core)) return match;
    const redacted = redactUrl(core);
    return redacted === core ? match : redacted + trailing;
  });
  return withUrls.replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{4,})/gi, `$1 ${REDACTED_VALUE}`);
}

/** Alias used at the record builder and read boundaries for message text. */
export function redactMessage(message: string): string {
  return redactText(message);
}

/** True when a field with this key must have its value withheld. */
export function isSensitiveFieldKey(key: string): boolean {
  if (typeof key !== "string") return false;
  const normalized = normalizeKey(key);
  if (normalized.length === 0) return false;
  return SENSITIVE_KEY_TERMS.some((term) => normalized.includes(term));
}

/**
 * Return the fields with every sensitive value withheld.
 *
 * The keys, their order and the shape of every value are preserved; a key whose
 * value is `undefined` stays present and undefined (the record builder drops it
 * later, exactly as it drops any other undefined field).
 */
export function redactFields(fields: LogFields): LogFields {
  const redacted: Record<string, LogFieldValue | undefined> = {};
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (value === undefined) {
      redacted[key] = value;
    } else if (isSensitiveFieldKey(key)) {
      redacted[key] = REDACTED_VALUE;
    } else if (typeof value === "string") {
      redacted[key] = redactText(value);
    } else if (Array.isArray(value)) {
      redacted[key] = typeof value[0] === "string"
        ? (value as readonly string[]).map((entry) => redactText(entry))
        : value;
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}
