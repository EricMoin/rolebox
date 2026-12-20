/**
 * Resolve a configured role/subagent model into a Pi child-spawn model string.
 *
 * Pi rejects bare model ids that exist under several providers as ambiguous and
 * rejects provider-qualified ids absent from its model catalog. A child must
 * therefore receive a fully qualified `provider/id` that the host catalog can
 * resolve:
 *   - a configured `provider/id` found through `modelRegistry.find()` is kept
 *     unchanged;
 *   - an unresolvable configured model (or `default`) falls back to the host
 *     session's active model, or to `pi.getSettings()` defaultProvider /
 *     defaultModel when no host model was captured;
 *   - a bare configured id is qualified with the host/default provider when
 *     one can be established.
 *
 * @module
 */

import { splitModel } from "../../model-ref.ts";
import {
  extensionNonEmptyString,
  isExtensionRecord,
  type PiExtensionModelRegistry,
} from "./extension-api.ts";

/** A fully qualified provider/model-id pair. */
export interface PiModelRef {
  readonly provider: string;
  readonly id: string;
}

/** Inputs the child-model resolver reads from the host. */
export interface PiChildModelHostInput {
  readonly modelRegistry?: PiExtensionModelRegistry;
  readonly model?: unknown;
  readonly settings?: unknown;
}

/** Extract a provider/id pair from a live Pi model object or model string. */
export function piModelRefOf(
  value: unknown,
  fallbackProvider?: string,
): PiModelRef | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const parsed = splitModel(trimmed);
    if (parsed !== null) return parsed;
    if (trimmed === "default") return undefined;
    return fallbackProvider !== undefined && fallbackProvider.length > 0
      ? { provider: fallbackProvider, id: trimmed }
      : undefined;
  }
  if (!isExtensionRecord(value)) return undefined;
  const provider =
    extensionNonEmptyString(value, "provider") ?? fallbackProvider;
  const id =
    extensionNonEmptyString(value, "id") ??
    extensionNonEmptyString(value, "modelID");
  if (provider === undefined || id === undefined) return undefined;
  return { provider, id };
}

/** Read `defaultProvider`/`defaultModel` from Pi settings when both are non-empty strings. */
export function readPiDefaultModel(settings: unknown): PiModelRef | undefined {
  if (!isExtensionRecord(settings)) return undefined;
  const provider = extensionNonEmptyString(settings, "defaultProvider")?.trim();
  const id = extensionNonEmptyString(settings, "defaultModel")?.trim();
  if (!provider || !id) return undefined;
  return { provider, id };
}

function registryHas(
  registry: PiExtensionModelRegistry | undefined,
  provider: string,
  id: string,
): boolean | undefined {
  if (registry === undefined || typeof registry.find !== "function") {
    return undefined;
  }
  try {
    return Boolean(registry.find(provider, id));
  } catch {
    return false;
  }
}

/** Resolve one configured model string for a spawned Pi child process. */
export function resolvePiChildModel(
  raw: string,
  host: PiChildModelHostInput,
): string {
  const trimmed = raw.trim();
  const settingsDefault = readPiDefaultModel(host.settings);
  const settingsProvider = settingsDefault?.provider;
  const hostRef = piModelRefOf(host.model, settingsProvider);
  const fallbackRef = hostRef ?? settingsDefault;
  const fallback =
    fallbackRef === undefined
      ? undefined
      : `${fallbackRef.provider}/${fallbackRef.id}`;
  const provider = hostRef?.provider ?? settingsDefault?.provider;

  if (trimmed.length === 0 || trimmed === "default") {
    return fallback ?? raw;
  }

  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const configuredProvider = trimmed.slice(0, slash);
    const configuredId = trimmed.slice(slash + 1);
    const found = registryHas(host.modelRegistry, configuredProvider, configuredId);
    if (found === true) return raw;
    if (fallback !== undefined) return fallback;
    return raw;
  }
  if (slash === 0 || slash === trimmed.length - 1) {
    return fallback ?? raw;
  }

  // A bare model id. Pi rejects ambiguous bare ids, so qualify with the known
  // host/default provider when available.
  if (provider !== undefined) {
    const qualified = `${provider}/${trimmed}`;
    const found = registryHas(host.modelRegistry, provider, trimmed);
    if (found !== false) return qualified;
  }
  if (fallback !== undefined) return fallback;
  return raw;
}
