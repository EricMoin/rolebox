/**
 * DSH asset-load observation descriptor.
 *
 * Rolebox skill/reference loaders report the structured outcome of a real load
 * attempt through the canonical `observeAssetLoad` port. This module turns
 * that outcome into a whitelisted descriptor that rides the DSH tool result to
 * the host:
 *
 *   - the descriptor is parked on the returned value under a private key
 *     (`ROLEBOX_ASSET_LOAD_KEY`) so it never changes the model-visible text
 *     (`toTextContent` still prefers `.output`) or the canonical ToolResult;
 *   - the pure `presentationMeta` projection copies ONLY the whitelisted
 *     descriptor (`{ assetLoad: { kind, name, ok, error? } }`) into DSH `meta`,
 *     which is persisted on the durable `tool/result` session event.
 *
 * Only the requested asset name (an identifier), a closed kind enum, a boolean
 * and a closed error enum are carried — never content, paths, arguments,
 * tool results or error text. Absolute-path-shaped names are hashed so no
 * machine path can enter observations or the judge summary.
 */
import { createHash } from "node:crypto";
import type {
  CanonicalAssetKind,
  CanonicalAssetLoadError,
  CanonicalAssetLoadObservation,
} from "../../../types.ts";

/** Private own key parking the whitelisted descriptor on a DSH result value. */
export const ROLEBOX_ASSET_LOAD_KEY = "roleboxAssetLoad";

/** Closed error vocabulary shared with the benchmark observation schema. */
export const ASSET_LOAD_ERRORS: ReadonlySet<string> = new Set<CanonicalAssetLoadError>([
  "not-found", "unreadable", "no-roles", "no-active-role", "denied",
  "invalid-name", "invalid-arguments", "cancelled", "unavailable",
  "invalid-output", "tool-error", "unknown",
]);

const MAX_ASSET_NAME = 200;
const NAME_HASH_PREFIX = "~name/";

/** Loader identity derived ONLY from the four published rolebox loader names. */
export interface AssetLoaderKind {
  readonly loader: "role-skill" | "role-reference";
  readonly kind: CanonicalAssetKind;
}

/** Map an exact published tool name to its loader identity, or undefined. */
export function assetLoaderKindOf(name: string): AssetLoaderKind | undefined {
  if (name === "load_role_skill" || name === "rb_load_role_skill") {
    return { loader: "role-skill", kind: "skill" };
  }
  if (name === "load_reference" || name === "rb_load_reference") {
    return { loader: "role-reference", kind: "reference" };
  }
  return undefined;
}

function isPathLikeName(value: string): boolean {
  return value.startsWith("/")
    || value.startsWith("\\")
    || /^[A-Za-z]:[\\/]/u.test(value)
    || /^file:/iu.test(value);
}

/**
 * Sanitize a requested asset name for observation: strip control/format
 * characters, trim, cap at 200 and hash absolute-path-shaped names to
 * `~name/<hex16>` so no machine path is retained. An empty result is "unknown".
 */
export function normalizeAssetLoadName(value: string): string {
  const stripped = value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  const bounded = stripped.length > MAX_ASSET_NAME ? stripped.slice(0, MAX_ASSET_NAME) : stripped;
  if (bounded.length === 0) return "unknown";
  if (isPathLikeName(stripped)) {
    const digest = createHash("sha256")
      .update(`rolebox-bench-asset-name\0${value}`)
      .digest("hex")
      .slice(0, 16);
    return `${NAME_HASH_PREFIX}${digest}`;
  }
  return bounded;
}

/** Normalize one error value into the closed enum (default `unknown`). */
export function normalizeAssetLoadError(value: unknown): CanonicalAssetLoadError {
  return typeof value === "string" && ASSET_LOAD_ERRORS.has(value)
    ? value as CanonicalAssetLoadError
    : "unknown";
}

function normalizeKind(value: unknown): CanonicalAssetKind | undefined {
  return value === "skill" || value === "reference" ? value : undefined;
}

function buildDescriptor(
  kind: CanonicalAssetKind,
  name: string,
  ok: boolean,
  error: CanonicalAssetLoadError | undefined,
): CanonicalAssetLoadObservation {
  return ok
    ? { kind, name, ok: true }
    : { kind, name, ok: false, error: error ?? "unknown" };
}

/**
 * Validate and normalize one raw descriptor (`{kind,name,ok,error?}`), dropping
 * malformed values instead of copying raw fields. The error is only carried on
 * a failed attempt and is always mapped into the closed enum.
 */
export function parseAssetLoadDescriptor(value: unknown): CanonicalAssetLoadObservation | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const kind = normalizeKind(record.kind);
  if (kind === undefined || typeof record.ok !== "boolean" || typeof record.name !== "string") {
    return undefined;
  }
  const name = normalizeAssetLoadName(record.name);
  return record.ok
    ? buildDescriptor(kind, name, true, undefined)
    : buildDescriptor(kind, name, false, normalizeAssetLoadError(record.error));
}

/** Normalize the observation a canonical loader reported through the port. */
export function normalizeReportedAssetLoad(
  loader: AssetLoaderKind,
  reported: CanonicalAssetLoadObservation,
  fallbackName: string,
): CanonicalAssetLoadObservation {
  const name = typeof reported.name === "string"
    ? normalizeAssetLoadName(reported.name)
    : normalizeAssetLoadName(fallbackName);
  const ok = reported.ok === true;
  return buildDescriptor(
    loader.kind,
    name,
    ok,
    ok ? undefined : normalizeAssetLoadError(reported.error),
  );
}

/** Fallback descriptor when a canonical loader returned without reporting. */
export function inferredAssetLoad(
  loader: AssetLoaderKind,
  fallbackName: string,
  result: unknown,
): CanonicalAssetLoadObservation {
  const name = normalizeAssetLoadName(fallbackName);
  if (result !== null && typeof result === "object" && !Array.isArray(result)) {
    return buildDescriptor(loader.kind, name, true, undefined);
  }
  return buildDescriptor(loader.kind, name, false, "unknown");
}

/**
 * Attach the whitelisted descriptor to a canonical DSH result value without
 * changing the model-visible text: strings become `{ output, <key> }` (rendered
 * via `.output`), objects gain the private own key.
 */
export function attachAssetLoadDescriptor(
  value: unknown,
  descriptor: CanonicalAssetLoadObservation,
): unknown {
  if (typeof value === "string") {
    return { output: value, [ROLEBOX_ASSET_LOAD_KEY]: descriptor };
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>), [ROLEBOX_ASSET_LOAD_KEY]: descriptor };
  }
  return {
    output: value === undefined || value === null ? "" : String(value),
    [ROLEBOX_ASSET_LOAD_KEY]: descriptor,
  };
}

/** Read the descriptor parked on a returned value (own private key only). */
export function parseAssetLoadValueDescriptor(value: unknown): CanonicalAssetLoadObservation | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, ROLEBOX_ASSET_LOAD_KEY)) return undefined;
  return parseAssetLoadDescriptor(record[ROLEBOX_ASSET_LOAD_KEY]);
}

/** Read the descriptor DSH persisted under `meta.assetLoad` (own key only). */
export function parseAssetLoadMeta(meta: unknown): CanonicalAssetLoadObservation | undefined {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const record = meta as Record<string, unknown>;
  if (!Object.hasOwn(record, "assetLoad")) return undefined;
  return parseAssetLoadDescriptor(record.assetLoad);
}

/**
 * Pure `presentationMeta` projection: copy ONLY the whitelisted descriptor as
 * `{ assetLoad }` (or `null` when no valid descriptor is present). Never reads
 * or copies `output`, `metadata`, `content` or arguments; never throws.
 */
export function extractAssetLoadMeta(value: unknown): { assetLoad: CanonicalAssetLoadObservation } | null {
  try {
    const descriptor = parseAssetLoadValueDescriptor(value);
    if (descriptor === undefined) return null;
    return { assetLoad: descriptor };
  } catch {
    return null;
  }
}

/** Map a DSH tool failure code to the closed asset error enum (never reads text). */
export function assetLoadErrorFromToolCode(code: unknown): CanonicalAssetLoadError {
  if (typeof code !== "string" || code.length === 0) return "tool-error";
  if (code === "ABORTED" || code === "ABORTED_BEFORE_DISPATCH") return "cancelled";
  if (code === "UNKNOWN_TOOL" || code === "TOOL_ACTIVATION_FAILED" || code === "TOOL_CONTEXT_UNAVAILABLE") {
    return "unavailable";
  }
  if (code === "INVALID_TOOL_OUTPUT") return "invalid-output";
  if (code.startsWith("APPROVAL_")) return "denied";
  return "tool-error";
}
