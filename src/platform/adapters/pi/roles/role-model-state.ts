/**
 * Pure model-state helpers for the Pi role switcher: live/persisted model
 * reference parsing shared by activation and restore paths.
 *
 * @module
 */

import { splitModel } from "../../../model-ref.ts";
import {
  extensionField,
  extensionNonEmptyString,
  isExtensionRecord,
} from "../extension-api.ts";

/** The model that was active before the first role switch. */
export interface BaseModelState {
  readonly provider: string;
  readonly id: string;
  /**
   * Live host model object when captured from a running context. Absent for a
   * base model restored from a persisted session entry; that ref is resolved
   * through `ctx.modelRegistry.find()` when needed.
   */
  readonly model?: unknown;
}

/** Extract a provider/id pair from a live or persisted model value. */
export function modelStateOf(value: unknown): BaseModelState | undefined {
  if (typeof value === "string") {
    const parsed = splitModel(value);
    return parsed === null ? undefined : { provider: parsed.provider, id: parsed.id };
  }
  if (!isExtensionRecord(value)) return undefined;
  const provider = extensionNonEmptyString(value, "provider");
  const id =
    extensionNonEmptyString(value, "id") ??
    extensionNonEmptyString(value, "modelID");
  if (provider === undefined || id === undefined) return undefined;
  return { provider, id, model: value };
}

/** Read the persisted base-model reference stored beside the active role id. */
export function persistedBaseModelOf(data: unknown): BaseModelState | undefined {
  const base = extensionField(data, "baseModel");
  if (!isExtensionRecord(base)) return undefined;
  const provider = extensionNonEmptyString(base, "provider");
  const id = extensionNonEmptyString(base, "id");
  if (provider === undefined || id === undefined) return undefined;
  return { provider, id };
}
