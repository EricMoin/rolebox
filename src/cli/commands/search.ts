import { defineCommand } from "citty";
import { loadConfig } from "../config.ts";
import { fetchRegistryManifest } from "../registry-client.ts";
import { escapeErrorForDisplay, escapeForDisplay } from "../display-safety.ts";
import { formatRoleSpec } from "../role-spec.ts";
import { effectiveRegistries } from "../sources.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import type { RegistryManifest } from "../types.ts";

export interface SearchJson {
  query: string | null;
  results: Array<{
    role: string;
    version: string;
    description: string;
    tags: string[];
    sources: Array<{
      name: string;
      version: string;
      description: string;
      tags: string[];
    }>;
    ambiguous: boolean;
  }>;
  registries: Array<{
    name: string;
    ok: boolean;
    roleCount?: number;
    error?: string;
  }>;
}

export async function search(
  query: string | undefined,
  noCache: boolean,
  registryFilter?: string,
  jsonOutput = false,
): Promise<void> {
  const config = loadConfig();
  const normalizedQuery = query?.toLowerCase();

  const allSources = effectiveRegistries(config);
  let sources = allSources;
  if (registryFilter) {
    const names = registryFilter.split(",").map((n) => n.trim()).filter((n) => n !== "");
    for (const name of names) {
      if (!allSources.some((r) => r.name === name)) {
        const configured = allSources.map((r) => escapeForDisplay(r.name)).join(", ") || "(none)";
        throw new Error(`Registry '${escapeForDisplay(name)}' not found. Configured sources: ${configured}`);
      }
    }
    sources = allSources.filter((r) => names.includes(r.name));
  }

  let foundAny = false;
  const failed: string[] = [];
  // roleId -> the selected sources that publish it, in lookup order.
  const publishers = new Map<string, string[]>();
  // roleId -> full candidate source metadata, in source order.
  const candidateSources = new Map<string, SearchJson["results"][number]["sources"]>();
  // roleId -> first-display order for matching roles.
  const displayed = new Set<string>();
  const displayedOrder: string[] = [];
  const registryStatus: SearchJson["registries"] = [];

  // Start every registry fetch concurrently but consume the results in source
  // order, so output and failure reporting stay deterministic.
  type ManifestOutcome =
    | { ok: true; manifest: RegistryManifest }
    | { ok: false; error: unknown };
  const pending = sources.map((registry): Promise<ManifestOutcome> => {
    try {
      return fetchRegistryManifest(registry, registry.ref, { noCache }).then(
        (manifest) => ({ ok: true as const, manifest }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    } catch (error) {
      return Promise.resolve({ ok: false as const, error });
    }
  });

  for (let index = 0; index < sources.length; index++) {
    const registry = sources[index]!;
    const outcome = await pending[index]!;
    if (!outcome.ok) {
      failed.push(registry.name);
      registryStatus.push({
        name: registry.name,
        ok: false,
        error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
      });
      writeWarningLine(
        `Warning: could not fetch registry "${escapeForDisplay(registry.name)}": ${escapeErrorForDisplay(outcome.error)}`,
      );
      continue;
    }

    const manifest = outcome.manifest;
    const entries = Object.entries(manifest.roles);
    registryStatus.push({
      name: registry.name,
      ok: true,
      roleCount: entries.length,
    });
    for (const [roleId, info] of entries) {
      const names = publishers.get(roleId);
      if (names) names.push(registry.name);
      else publishers.set(roleId, [registry.name]);
      const candidates = candidateSources.get(roleId);
      const candidate = {
        name: registry.name,
        version: info.version,
        description: info.description,
        tags: [...info.tags],
      };
      if (candidates) candidates.push(candidate);
      else candidateSources.set(roleId, [candidate]);
    }

    const filtered = normalizedQuery
      ? entries.filter(([roleId, info]) => {
          const searchText =
            `${roleId} ${info.description} ${info.tags.join(" ")}`.toLowerCase();
          return searchText.includes(normalizedQuery);
        })
      : entries;

    if (filtered.length === 0) continue;

    foundAny = true;
    if (!jsonOutput) writeStdoutLine(`Results from ${escapeForDisplay(registry.name)}:`);
    for (const [roleId, info] of filtered) {
      if (!displayed.has(roleId)) {
        displayed.add(roleId);
        displayedOrder.push(roleId);
      }
      if (!jsonOutput) {
        const padded = escapeForDisplay(roleId).padEnd(24);
        writeStdoutLine(`  ${padded} ${escapeForDisplay(info.version)}  ${escapeForDisplay(info.description)}`);
      }
    }
  }

  // A role published by more than one selected source is ambiguous to an
  // unprefixed `rolebox install <role>` — name the candidates.
  if (!jsonOutput) {
    for (const [roleId, names] of publishers) {
      if (names.length < 2 || !displayed.has(roleId)) continue;
      const example = formatRoleSpec({ registry: names[0]!, roleId });
      writeStdoutLine(
        `Note: '${escapeForDisplay(roleId)}' is published by ${names.length} sources (${names.map(escapeForDisplay).join(", ")}) — choose one with 'rolebox install ${escapeForDisplay(example)}'.`,
      );
    }
  }

  if (!foundAny) {
    if (sources.length > 0 && failed.length === sources.length) {
      writeWarningLine(
        `Warning: could not fetch any configured registry (${failed.length}/${sources.length}) — the result is unknown, not empty.`,
      );
    }
    if (!jsonOutput) {
      if (normalizedQuery) {
        writeStdoutLine(
          `No roles matching '${escapeForDisplay(normalizedQuery)}'. Try a different search term.`,
        );
      } else {
        writeStdoutLine("No roles found in any registry.");
      }
    }
  }

  if (jsonOutput) {
    const results: SearchJson["results"] = displayedOrder.map((roleId) => {
      const candidateList = candidateSources.get(roleId) ?? [];
      const first = candidateList[0];
      return {
        role: roleId,
        version: first?.version ?? "",
        description: first?.description ?? "",
        tags: first ? [...first.tags] : [],
        sources: candidateList,
        ambiguous: candidateList.length > 1,
      };
    });
    writeJson({
      query: query ?? null,
      results,
      registries: registryStatus,
    } satisfies SearchJson);
  }
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

export default defineCommand({
  meta: {
    name: "search",
    description: "Search available roles in registries",
  },
  args: {
    query: {
      type: "positional",
      required: false,
      description: "Search query (matches name, description, tags)",
    },
    noCache: {
      type: "boolean",
      alias: ["no-cache"],
      description: "Bypass registry cache",
    },
    registry: {
      type: "string",
      description: "Search only these sources (comma-separated names)",
    },
    json: {
      type: "boolean",
      description: "Output results with candidate source info as JSON",
    },
  },
  async run({ args }) {
    await search(args.query, args.noCache ?? false, args.registry, args.json ?? false);
  },
});
