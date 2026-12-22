import { DEFAULT_GIT_BRANCH } from "../constants.ts";
import { parseRegistryUrl } from "./source-url.ts";
import type { RegistryEntry, RegistryManifest, RoleboxConfig } from "./types.ts";

/**
 * Role sources: the built-in registry plus every source the user added on top of
 * it. This module is the single owner of "which sources exist and in what order
 * they are consulted" — it is pure (no fs, no network, no config loading) so the
 * commands, the pickers and the tests all resolve sources the same way.
 */

/** Name of the source that ships with rolebox. */
export const BUILTIN_REGISTRY_NAME = "oh-my-role";

/** The source that ships with rolebox, used when the config does not name it. */
export const BUILTIN_REGISTRY: Readonly<RegistryEntry> = {
  name: BUILTIN_REGISTRY_NAME,
  url: "https://github.com/EricMoin/oh-my-role",
  default: true,
};

/** A configured source plus the resolved built-in flag. */
export interface ResolvedRegistry extends RegistryEntry {
  readonly builtin: boolean;
}

/**
 * Expand a config's `registries` into the effective source list.
 *
 * `registries: []` is an explicit opt-out — it means "no sources" and stays
 * empty. Otherwise the built-in source is always available: an entry named
 * `oh-my-role` in the file IS the built-in (keeping its own url/ref) and is
 * listed first; a file that does not name it gets the shipped default
 * prepended. Every entry is copied, so callers can normalize or edit the result
 * without writing those changes back into the user's config.
 *
 * The built-in's `default` flag is normalized so no two sources claim it: a
 * custom entry with `default: true` demotes the built-in, and the built-in is
 * the fallback default when nothing else claims it.
 */
export function effectiveRegistries(config: RoleboxConfig): ResolvedRegistry[] {
  if (config.registries.length === 0) return [];

  const builtinIndex = config.registries.findIndex((r) => r.name === BUILTIN_REGISTRY_NAME);
  const builtinEntry = builtinIndex === -1 ? BUILTIN_REGISTRY : config.registries[builtinIndex];
  const customEntries = config.registries.filter((_, index) => index !== builtinIndex);
  const customClaimsDefault = customEntries.some((r) => r.default === true);

  return [
    { ...builtinEntry, builtin: true, default: !customClaimsDefault },
    ...customEntries.map((entry) => ({ ...entry, builtin: false })),
  ];
}

/**
 * The source an unprefixed role is resolved from: the first entry flagged
 * `default`, else the first effective source. `undefined` when no source is
 * configured at all.
 */
export function defaultRegistry(config: RoleboxConfig): ResolvedRegistry | undefined {
  const registries = effectiveRegistries(config);
  return registries.find((r) => r.default === true) ?? registries[0];
}

/** Look an effective source up by exact name. */
export function findRegistry(config: RoleboxConfig, name: string): ResolvedRegistry | undefined {
  return effectiveRegistries(config).find((r) => r.name === name);
}

/** Whether `name` is the built-in source's name. */
export function isBuiltinName(name: string): boolean {
  return name === BUILTIN_REGISTRY_NAME;
}

/**
 * Whether a source URL is served by GitLab (gitlab.com or a self-hosted
 * instance). Uses the same detection `registry add` and the client use; an
 * unparseable URL is not a GitLab URL.
 */
export function isGitLabUrl(url: string): boolean {
  try {
    return parseRegistryUrl(url).kind === "gitlab";
  } catch {
    return false;
  }
}

/**
 * The order sources are consulted in when a role is named without a source: the
 * default source first, then the rest in config order.
 */
export function lookupOrder(config: RoleboxConfig): ResolvedRegistry[] {
  const registries = effectiveRegistries(config);
  const preferred = defaultRegistry(config);
  if (!preferred) return registries;
  return [preferred, ...registries.filter((r) => r.name !== preferred.name)];
}

/** The source that publishes a role, with the manifest it was found in. */
export interface RoleSourceMatch {
  registry: ResolvedRegistry;
  manifest: RegistryManifest;
}

/** A source whose manifest could not be fetched, and why. */
export interface RoleSourceFailure {
  registry: ResolvedRegistry;
  message: string;
}

export interface RoleLookupResult {
  /** First match in lookup order (kept for callers that need one candidate). */
  match?: RoleSourceMatch;
  /** Every reachable source that publishes the role, in lookup order. */
  matches: RoleSourceMatch[];
  failures: RoleSourceFailure[];
  /** Sources that answered but do not publish the role. */
  searched: string[];
}

/**
 * Find every source (in lookup order) that publishes `roleId`.
 *
 * All configured sources are consulted so an ambiguous bare role id can be
 * reported instead of silently taking the first publisher. Each returned match
 * carries its fetched manifest so the caller never re-fetches it. A source that
 * cannot be fetched is recorded in `failures` and skipped rather than failing
 * the lookup — one unreachable source must not hide a role another one
 * publishes.
 */
export async function resolveRoleSource(
  roleId: string,
  config: RoleboxConfig,
  opts: {
    fetchManifest: (
      registry: RegistryEntry,
      ref: string | undefined,
      options: { noCache?: boolean },
    ) => Promise<RegistryManifest>;
    noCache?: boolean;
  },
): Promise<RoleLookupResult> {
  const failures: RoleSourceFailure[] = [];
  const searched: string[] = [];
  const matches: RoleSourceMatch[] = [];
  const order = lookupOrder(config);

  type Outcome =
    | { ok: true; registry: ResolvedRegistry; manifest: RegistryManifest }
    | { ok: false; registry: ResolvedRegistry; message: string };

  const outcomes = await Promise.all(
    order.map(async (registry): Promise<Outcome> => {
      const ref = registry.ref ?? DEFAULT_GIT_BRANCH;
      try {
        const manifest = await opts.fetchManifest(registry, ref, { noCache: opts.noCache });
        return { ok: true, registry, manifest };
      } catch (err) {
        return {
          ok: false,
          registry,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  for (const outcome of outcomes) {
    if (!outcome.ok) {
      failures.push({ registry: outcome.registry, message: outcome.message });
      continue;
    }
    if (outcome.manifest.roles[roleId]) {
      matches.push({ registry: outcome.registry, manifest: outcome.manifest });
    } else {
      searched.push(outcome.registry.name);
    }
  }

  return {
    ...(matches.length > 0 ? { match: matches[0] } : {}),
    matches,
    failures,
    searched,
  };
}
