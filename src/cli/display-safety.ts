/**
 * Display safety helpers for CLI output.
 *
 * Values that come from a remote manifest, the lock file or the user config
 * end up on a terminal, in a log or in JSON. They must never be able to inject
 * control sequences or leak URL credentials. This module is dependency-free so
 * any command can import it without pulling in the network client.
 *
 * The default contract is deliberately the strict one: every helper that turns
 * a value into terminal text (including plain field escaping) both redacts
 * URL/credential shapes and escapes control characters. URL fallbacks also
 * cover values `new URL` refuses to parse (spaces, broken IPv6, …), so a
 * malformed config value cannot bypass redaction. JSON output keeps data
 * values otherwise intact (only credential-shaped text is redacted) because
 * JSON.encode already escapes controls.
 *
 * @module
 */

const CONTROL_CHARACTERS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * Render control characters as `\xNN` escapes instead of emitting them, so the
 * output still says what arrived without driving the terminal.
 */
function escapeControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS_RE, (ch) => {
    const code = ch.codePointAt(0)!.toString(16).padStart(2, "0").toUpperCase();
    return `\\x${code}`;
  });
}

/**
 * The start of a URL: a scheme followed by one or more slashes (one slash
 * covers truncated URLs and mixed/backslash forms used by special schemes), or
 * the protocol-relative `//` form.
 */
const URL_PREFIX_RE =
  /(?:[A-Za-z][A-Za-z0-9+.-]*:\/{1,}|(?:https?|ftp|ws|wss|file):\\{1,}|\/{2,})/gi;

/**
 * Characters that mean a `//` is part of an existing token (a URL path, an
 * earlier scheme URL, …) rather than the start of a protocol-relative URL.
 */
const PROTOCOL_RELATIVE_FORBIDDEN_PREV_RE = /[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]/;

const WHITESPACE_RE = /\s/;

/**
 * A whitespace-delimited token that is already a complete host. Used only to
 * avoid consuming prose after a URL (`https://example.com contact user@…`);
 * usernames with spaces (`EXAMPLE USER`) do not look like this.
 */
const HOSTISH_TOKEN_RE =
  /^(?:localhost|\[[0-9A-Fa-f:.]+\]|\d{1,3}(?:\.\d{1,3}){3}|(?:[A-Za-z0-9-]+\.)+[A-Za-z][A-Za-z0-9-]*)(?::\d+)?$/;

/**
 * A scheme-less `user:password@host` fragment, e.g. a parser snippet that
 * windowed a long line around the failure or a role spec split into fields.
 * Complete URLs are handled before this pass. The username class accepts
 * Unicode and URL userinfo punctuation (`~`, `!`, …) while stopping at
 * whitespace and composite-key punctuation (`{`, `"`, `=`, …) so an embedded
 * credential keeps its surrounding metric or field prefix intact.
 */
const BARE_CREDENTIAL_USERINFO_RE =
  /([^\s/@:?#"'`{}\[\](),;<>|=]*):([^\s/@?#]+)@/g;

/**
 * `registry:role@version` is the ordinary role spec shape, not userinfo. Only
 * a version-looking suffix is exempted, so a scheme-less `user:pass@host`
 * fragment is still redacted. The version may be followed by field syntax such
 * as `="value"`, not just the end of the token.
 */
const VERSION_LIKE_SUFFIX_RE =
  /^(?:v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|latest)(?=$|[\s"'`=,;!?)\]}<>])/i;

const URL_SCHEME_IN_TEXT_RE = /[A-Za-z][A-Za-z0-9+.-]*:[\\/]{1,}/;

/** A token that itself starts with a URL prefix (including a Windows drive path). */
const TOKEN_URL_START_RE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:[\\/]|\/{2})/;

const LOOSE_CREDENTIAL_HOST_RE =
  /^(?:\[[^\]\s]*\]?(?::\d+)?|[^\s/?#@"'<>():]+(?::\d+)?)$/;

const TRAILING_DISPLAY_PUNCTUATION_RE = /["'`.,;!?)\]}]+$/;

function stripTrailingDisplayPunctuation(token: string): string {
  return token.replace(TRAILING_DISPLAY_PUNCTUATION_RE, "");
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && WHITESPACE_RE.test(ch);
}

/**
 * Whether the text after an `@` still starts with a host-shaped authority.
 * Malformed hosts (a space inside a hostname) are accepted by joining their
 * first few whitespace tokens; a later email address or a prose
 * `git@host:owner/repo` is not mistaken for the credential host.
 */
function looksLikeCredentialHost(candidate: string): boolean {
  const tokens = candidate.trimStart().split(/\s+/).slice(0, 4);
  for (let count = 1; count <= tokens.length; count++) {
    const joined = stripTrailingDisplayPunctuation(tokens.slice(0, count).join(""));
    if (joined !== "" && (HOSTISH_TOKEN_RE.test(joined) || LOOSE_CREDENTIAL_HOST_RE.test(joined))) {
      return true;
    }
  }
  return false;
}

/**
 * Scan the authority-ish region after a URL prefix.
 *
 * Normally the authority ends at whitespace or a path/query/fragment
 * delimiter. A slash inside an unmatched `[` is kept inside the region: an
 * unparseable IPv6 authority (`https://user:pass@[bad/path`) still has to be
 * scanned for its `@` instead of being mistaken for a path. With
 * `stopAtWhitespace = false` the scan only stops at path delimiters, which is
 * the span a whitespace-bearing malformed userinfo may cover.
 */
function scanAuthorityEnd(text: string, start: number, stopAtWhitespace: boolean): number {
  let insideBracket = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "[") {
      insideBracket = true;
    } else if (ch === "]" && insideBracket) {
      insideBracket = false;
    }
    if (stopAtWhitespace && isWhitespace(ch)) return i;
    if (!insideBracket && (ch === "/" || ch === "?" || ch === "#")) return i;
  }
  return text.length;
}

function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && isWhitespace(text[i])) i++;
  return i;
}

/**
 * Redact the userinfo of every URL/protocol-relative prefix in a value.
 *
 * The authority may begin after whitespace (`https:// EXAMPLE_USER@host` is
 * malformed but still carries userinfo), span whitespace (a whitespace-bearing
 * username/password), or contain malformed punctuation such as an unmatched
 * `[`. The whole userinfo span is replaced by `***@`; the host/path after it
 * stays available as the diagnostic reason. A token that is already a complete
 * host without `@` is left alone so a URL in ordinary prose does not swallow a
 * later email address, and `git@host:owner/repo` is never treated as a URL.
 */
function redactUrlAuthorities(text: string): string {
  let result = "";
  let cursor = 0;
  URL_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PREFIX_RE.exec(text)) !== null) {
    const prefix = match[0];
    if (prefix.startsWith("/")) {
      const previous = match.index > 0 ? text[match.index - 1]! : "";
      if (previous !== "" && PROTOCOL_RELATIVE_FORBIDDEN_PREV_RE.test(previous)) continue;
    }
    const authorityStart = match.index + prefix.length;
    if (authorityStart >= text.length) continue;

    const tokenStart = skipWhitespace(text, authorityStart);
    if (tokenStart >= text.length) continue;
    if (/[/?#]/.test(text[tokenStart]!)) continue;

    const tokenEnd = scanAuthorityEnd(text, tokenStart, true);
    const head = text.slice(tokenStart, tokenEnd);
    let at: number;
    const headAt = head.lastIndexOf("@");
    if (headAt !== -1) {
      if (headAt === 0) continue;
      at = tokenStart + headAt;
    } else {
      if (
        head === "" ||
        HOSTISH_TOKEN_RE.test(stripTrailingDisplayPunctuation(head)) ||
        (tokenEnd < text.length && /[/?#]/.test(text[tokenEnd]!))
      ) {
        continue;
      }
      const limit = scanAuthorityEnd(text, tokenStart, false);
      at = -1;
      for (
        let candidate = text.indexOf("@", tokenEnd);
        candidate !== -1 && candidate < limit;
        candidate = text.indexOf("@", candidate + 1)
      ) {
        if (candidate <= tokenStart) continue;
        if (!looksLikeCredentialHost(text.slice(candidate + 1, limit))) continue;
        at = candidate;
        break;
      }
      if (at === -1) continue;
    }

    // Remove leading whitespace and the entire userinfo, not just the last
    // token before `@`; a parser-split fragment cannot resurrect the removed
    // prefix later.
    result += `${text.slice(cursor, authorityStart)}***@`;
    cursor = at + 1;
    URL_PREFIX_RE.lastIndex = at + 1;
  }
  return result + text.slice(cursor);
}

/**
 * Whether a bare `xxx:yyy@` match is part of a complete URL token or the
 * ordinary `registry:role@version` role spec shape, both of which must stay
 * byte-identical.
 */
function skipBareCredentialMatch(text: string, start: number, end: number): boolean {
  let tokenStart = start;
  while (tokenStart > 0 && !/\s/.test(text[tokenStart - 1]!)) tokenStart--;
  let tokenEnd = end;
  while (tokenEnd < text.length && !/\s/.test(text[tokenEnd]!)) tokenEnd++;

  // A URL path can itself contain `name:value@host`; never rewrite it.
  if (URL_SCHEME_IN_TEXT_RE.test(text.slice(tokenStart, start))) return true;
  const tokenHead = text.slice(tokenStart, tokenEnd).replace(/^["'`([{<]+/, "");
  // A token that *is* a URL (or a Windows path) must not be re-read as a bare
  // credential: its scheme/drive prefix is not userinfo.
  if (TOKEN_URL_START_RE.test(tokenHead)) return true;

  const suffix = text
    .slice(end, tokenEnd)
    .replace(/["'`)\]}>,;.!?]+$/g, "");
  return VERSION_LIKE_SUFFIX_RE.test(suffix);
}

const BARE_USERNAME_WORD_RE = /^[^\s/@:?#"'`{}\[\](),;<>|=]+$/;
const LEADING_DISPLAY_PUNCTUATION_RE = /^["'`([{<]+/;

/**
 * A scheme-less username may itself contain spaces (`EXAMPLE USER:pass@host`).
 * The regex can only start at the last word, so walk the credential phrase
 * backwards over ordinary whitespace-separated words up to punctuation or a
 * line boundary; the whole username is replaced instead of leaking its prefix.
 */
function extendBareCredentialStart(text: string, start: number, floor: number): number {
  // Only a standalone username word can be extended across spaces. A
  // credential embedded after composite punctuation (`source="user:pass@…`)
  // must keep that prefix byte-identical.
  if (start > floor && !isWhitespace(text[start - 1])) return start;
  let extended = start;
  let wordStart = start;
  while (wordStart > floor && !isWhitespace(text[wordStart - 1])) wordStart--;
  for (;;) {
    if (wordStart <= floor) return extended;
    // Only ordinary spaces belong to a display word; tabs/newlines are
    // structural separators and control characters are already escaped by the
    // terminal helpers.
    let separator = wordStart - 1;
    if (text[separator] !== " ") return extended;
    while (separator >= floor && text[separator] === " ") separator--;
    if (separator < floor) return extended;
    let previousStart = separator;
    while (previousStart > floor && !isWhitespace(text[previousStart - 1])) previousStart--;

    let previous = text.slice(previousStart, separator + 1);
    const leadingPunctuation = previous.match(LEADING_DISPLAY_PUNCTUATION_RE)?.[0] ?? "";
    previous = previous.slice(leadingPunctuation.length);
    if (!BARE_USERNAME_WORD_RE.test(previous) || !/[\p{L}\p{N}]/u.test(previous)) return extended;
    extended = previousStart + leadingPunctuation.length;
    wordStart = previousStart;
  }
}

/**
 * Whether a bare-credential match is already the `***@` mask produced by an
 * earlier sanitization. A JSON delimiter (`"key":"***@host"`) can otherwise
 * look like a new `username:password@` credential, so re-sanitizing already-
 * safe JSON output would corrupt it. A non-empty username before the mask is
 * still userinfo (`user:***@host`, `endpoint:***@example.com`) and must be
 * redacted so the credential prefix cannot leak.
 */
function isAlreadyRedactedBareCredential(username: string, password: string): boolean {
  if (username !== "") return false;
  const masked = password.replace(/^["'`([{<]+/, "");
  return masked === "***";
}

/** Redact scheme-less credential fragments left after URL prefix handling. */
function redactBareCredentials(text: string): string {
  let result = "";
  let cursor = 0;
  BARE_CREDENTIAL_USERINFO_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_CREDENTIAL_USERINFO_RE.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (skipBareCredentialMatch(text, match.index, end)) continue;
    if (isAlreadyRedactedBareCredential(match[1] ?? "", match[2] ?? "")) continue;
    const credentialStart = match[1] === ""
      ? match.index
      : extendBareCredentialStart(text, match.index, cursor);
    const start = Math.max(cursor, credentialStart);
    result += `${text.slice(cursor, start)}***@`;
    cursor = end;
  }
  return result + text.slice(cursor);
}

/** Redact credential shapes in already-transformed text (no control handling). */
function redactCredentialPatterns(text: string): string {
  return redactBareCredentials(redactUrlAuthorities(text));
}

/**
 * Text from a remote manifest, made safe to print.
 *
 * URL userinfo (complete or truncated, parseable or not) is replaced with
 * `***@`, and control characters are rendered as `\xNN` escapes instead of
 * being emitted. Ordinary text — including plain email addresses without a
 * userinfo colon or URL scheme and ordinary `registry:role@version` specs — is
 * left byte-identical.
 */
export function escapeForDisplay(value: unknown): string {
  return redactCredentialPatterns(escapeControlCharacters(String(value)));
}

/**
 * Escape each line of a multi-line text value while preserving the line
 * structure itself as output structure (newlines are not emitted from the
 * untrusted value's other control characters).
 */
export function escapeMultilineForDisplay(value: unknown): string {
  return String(value)
    .split("\n")
    .map((line) => escapeForDisplay(line))
    .join("\n");
}

/**
 * A URL as it may appear in terminal or JSON output: the userinfo section is
 * replaced by `***@`, so a password (or username) embedded in a source URL is
 * never echoed into a terminal, a log or a JSON field. A parseable URL
 * without credentials is returned unchanged apart from control escaping.
 *
 * A value that `new URL` cannot parse still gets the URL-shape redaction
 * (authority before the path/query, including whitespace-bearing userinfo),
 * control-escaped, so the result is safe for both terminals and JSON.
 */
export function redactUrlForDisplay(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "") return escapeForDisplay(url);
    parsed.username = "***";
    parsed.password = "";
    return escapeForDisplay(parsed.toString());
  } catch {
    return escapeForDisplay(url);
  }
}

/** A URL safe to print on a terminal: credentials redacted, controls escaped. */
export function formatUrlForDisplay(url: string): string {
  return escapeForDisplay(redactUrlForDisplay(url));
}

/**
 * Arbitrary text made safe to print: URL/credential shapes are redacted and
 * control characters are escaped. This is the same strict contract as
 * {@link escapeForDisplay}; the separate name is kept for error-message and
 * parser boundaries whose intent is "sanitize this whole message".
 */
export function sanitizeTextForDisplay(value: unknown): string {
  return escapeForDisplay(value);
}

/**
 * Redact credential-shaped text without escaping controls. JSON encoding owns
 * control escaping, so JSON data values keep their original content except for
 * URL userinfo, which must never appear in output (including non-URL fields
 * that happen to embed a URL).
 */
export function redactCredentialsInText(value: unknown): string {
  return redactCredentialPatterns(String(value));
}

const JSON_CIRCULAR_ERROR = "Converting circular structure to JSON";

/**
 * Resolve a value's `toJSON` hook the way `JSON.stringify` does (objects,
 * functions and BigInt), so the key-rewriting prepass keeps serialization
 * semantics for Dates and custom `toJSON` implementations.
 */
function resolveJsonToJson(value: unknown, key: string): unknown {
  let toJSON: unknown;
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    toJSON = (value as { readonly toJSON?: unknown }).toJSON;
  } else if (typeof value === "bigint") {
    toJSON = (BigInt.prototype as { toJSON?: unknown }).toJSON;
  } else {
    return value;
  }
  if (typeof toJSON !== "function") return value;
  return (toJSON as (this: unknown, key: string) => unknown).call(value, key);
}

/**
 * Copy a JSON-bound value, rewriting object keys through
 * {@link redactCredentialsInText}. `JSON.stringify` cannot rename keys and its
 * replacer only sees values, so this prepass mirrors its traversal:
 * `toJSON`/boxed primitives keep their semantics, cycles throw like the
 * serializer, and redacted-key collisions receive deterministic suffixes
 * instead of silently dropping an entry. Ordinary keys stay byte-identical.
 */
function redactJsonObjectKeys(value: unknown, key: string, ancestors: WeakSet<object>): unknown {
  const prepared = resolveJsonToJson(value, key);
  if (typeof prepared !== "object" || prepared === null) return prepared;

  if (prepared instanceof Number) return prepared.valueOf();
  if (prepared instanceof String) return prepared.valueOf();
  if (prepared instanceof Boolean) return prepared.valueOf();
  if (prepared instanceof BigInt) {
    throw new TypeError("Do not know how to serialize a BigInt");
  }

  if (ancestors.has(prepared)) throw new TypeError(JSON_CIRCULAR_ERROR);
  ancestors.add(prepared);
  try {
    if (Array.isArray(prepared)) {
      const result = new Array<unknown>(prepared.length);
      for (let index = 0; index < prepared.length; index++) {
        result[index] = redactJsonObjectKeys(prepared[index], String(index), ancestors);
      }
      return result;
    }

    const rawKeys = Object.keys(prepared);
    const redactedKeys = rawKeys.map((rawKey) => redactCredentialsInText(rawKey));
    const usedKeys = new Set<string>();
    for (let index = 0; index < rawKeys.length; index++) {
      if (redactedKeys[index] === rawKeys[index]) usedKeys.add(rawKeys[index]!);
    }
    const result = Object.create(null) as Record<string, unknown>;
    for (let index = 0; index < rawKeys.length; index++) {
      const rawKey = rawKeys[index]!;
      const preferred = redactedKeys[index]!;
      let outputKey = preferred;
      if (preferred !== rawKey) {
        for (let suffix = 2; usedKeys.has(outputKey); suffix++) {
          outputKey = `${preferred}_${suffix}`;
        }
        usedKeys.add(outputKey);
      }
      result[outputKey] = redactJsonObjectKeys(
        (prepared as Record<string, unknown>)[rawKey],
        rawKey,
        ancestors,
      );
    }
    return result;
  } finally {
    ancestors.delete(prepared);
  }
}

/**
 * `JSON.stringify` for CLI output: credential-shaped text in every string value
 * and object key is passed through {@link redactCredentialsInText}, while
 * controls/quotes stay JSON-encoded by the serializer itself so the document is
 * valid and fields keep their value semantics. Redacted key collisions keep
 * each entry under a deterministic suffixed key rather than overwriting one.
 * URL-specific fields should still be normalized with {@link redactUrlForDisplay}
 * before stringify so malformed URLs also get the URL-shape fallback.
 */
export function stringifyJsonForDisplay(value: unknown, space: number | string = 2): string {
  return (
    JSON.stringify(
      redactJsonObjectKeys(value, "", new WeakSet<object>()),
      (_key, item) => (typeof item === "string" ? redactCredentialsInText(item) : item),
      space,
    ) ?? "null"
  );
}

/** The message of an unknown thrown value, safe to print on a terminal. */
export function escapeErrorForDisplay(error: unknown): string {
  let value: unknown = error;
  try {
    if (error instanceof Error) value = error.message;
  } catch {
    value = "unknown error";
  }
  return escapeForDisplay(value);
}

const MAX_ERROR_CAUSE_DEPTH = 8;

/**
 * A display-safe copy of a thrown value, for use as an error `cause`.
 *
 * Node's inspection of an error object (`console.error(error)`) prints the
 * whole cause chain. Keeping the original error as `cause` would therefore
 * re-print the raw URL, path or control characters that the outer message just
 * sanitized. The copy keeps the escaped/redacted message (diagnostic reason),
 * preserves the error name, and rebuilds the cause chain recursively, but
 * carries over no raw properties. Stacks are new and contain only the
 * sanitized message.
 */
export function sanitizeErrorForDisplay(error: unknown): Error {
  return sanitizedError(error, new WeakSet<object>(), 0);
}

function sanitizedError(error: unknown, seen: WeakSet<object>, depth: number): Error {
  const message = escapeErrorForDisplay(error);
  let rawCause: unknown;
  if (depth < MAX_ERROR_CAUSE_DEPTH && error !== null && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    try {
      rawCause = (error as { cause?: unknown }).cause;
    } catch {
      rawCause = undefined;
    }
  }
  const cause = rawCause === undefined ? undefined : sanitizedError(rawCause, seen, depth + 1);
  const safe = cause === undefined ? new Error(message) : new Error(message, { cause });
  if (error instanceof Error) {
    let rawName: unknown;
    try {
      rawName = error.name;
    } catch {
      rawName = undefined;
    }
    if (typeof rawName === "string" && rawName !== "") {
      const name = escapeForDisplay(rawName);
      if (name !== "Error") safe.name = name;
    }
  }
  return safe;
}
