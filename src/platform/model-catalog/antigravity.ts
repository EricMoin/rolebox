/**
 * Antigravity model catalog.
 *
 * Antigravity selects models by built-in tier aliases (`flash_lite`, `flash`,
 * `pro`) for both custom subagent Markdown files (`agents/*.md`) and
 * `ConversationService/CreateConversation`. When an optional `models.json`
 * document exists under the Antigravity config directory (same provider-map
 * structure used by pi), its entries are merged alongside the built-in tiers.
 *
 * @module
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { antigravityPlatformPaths } from "../paths.ts";
import { parseJsonc } from "../../utils/jsonc.ts";
import type { ModelOption, ModelReadOptions } from "./types.ts";

/** Built-in Antigravity model tier aliases accepted by agents and ConversationService. */
export const ANTIGRAVITY_MODEL_TIERS: readonly ModelOption[] = [
  { id: "flash", name: "Flash (fast tier)", provider: "antigravity" },
  { id: "flash_lite", name: "Flash Lite (lightest tier)", provider: "antigravity" },
  { id: "pro", name: "Pro (deep reasoning tier)", provider: "antigravity" },
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Resolve the optional Antigravity models document
 * (`<configDir ?? antigravity config home>/models.json`).
 */
export function getAntigravityModelsPath(configDir?: string): string {
  return join(configDir ?? antigravityPlatformPaths().configDir, "models.json");
}

/**
 * Read Antigravity's model catalog: built-in tier aliases (`flash_lite`,
 * `flash`, `pro`) plus any custom provider/model entries declared in
 * `<configDir>/models.json`.
 */
export function readAntigravityCatalog(opts: ModelReadOptions = {}): ModelOption[] {
  const byId = new Map<string, ModelOption>();

  for (const tier of ANTIGRAVITY_MODEL_TIERS) {
    byId.set(tier.id, { ...tier });
  }

  const modelsPath = getAntigravityModelsPath(opts.configDir);
  if (existsSync(modelsPath)) {
    try {
      const parsed = parseJsonc(readFileSync(modelsPath, "utf-8"));
      const root = asRecord(parsed);
      const providers = root ? asRecord(root.providers) : null;
      if (providers) {
        for (const [providerId, providerValue] of Object.entries(providers)) {
          const provider = asRecord(providerValue);
          if (!provider || !Array.isArray(provider.models)) continue;
          for (const modelValue of provider.models) {
            if (typeof modelValue === "string" && modelValue.length > 0) {
              const id = `${providerId}/${modelValue}`;
              byId.set(id, { id, name: modelValue, provider: providerId });
              continue;
            }
            const entry = asRecord(modelValue);
            if (!entry || typeof entry.id !== "string" || entry.id.length === 0) continue;
            const id = `${providerId}/${entry.id}`;
            const name =
              typeof entry.name === "string" && entry.name.length > 0
                ? entry.name
                : entry.id;
            byId.set(id, { id, name, provider: providerId });
          }
        }
      }
    } catch {
      // Malformed optional models.json degrades to the built-in tier list.
    }
  }

  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
