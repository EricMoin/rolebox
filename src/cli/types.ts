/** One role published by a registry manifest. */
export interface RegistryManifestRole {
  version: string;
  description: string;
  tags: string[];
  /** Optional digest (e.g. "sha256-<hex>") the installed tree is verified against. */
  integrity?: string;
  /**
   * Optional archive location for this role. Absolute http(s) URLs are used
   * as-is; a relative path resolves against the manifest URL. Honored by
   * `http` sources, which have no hosting API to fall back on.
   */
  archive?: string;
}

export interface RegistryManifest {
  name: string;
  description: string;
  url: string;
  roles: Record<string, RegistryManifestRole>;
}

export interface RegistryEntry {
  name: string;
  url: string;
  /** Git branch or tag the manifest and tarball are read from. Defaults to DEFAULT_GIT_BRANCH. */
  ref?: string;
  default?: boolean;
}

export interface RoleboxConfig {
  registries: RegistryEntry[];
}

/** Where a role's source lives: a configured registry or a user-authored directory. */
export type RoleSourceKind = "registry" | "local";

/**
 * A registry-installed role. The serialized shape is unchanged from earlier
 * lock files: `source` is optional and omitted on write so existing lock files
 * round-trip byte-identically.
 */
export interface RegistryLockEntry {
  role: string;
  source?: "registry";
  registry: string;
  version: string;
  installedAt: string;
  integrity: string;
}

/**
 * A user-authored role directory registered by `rolebox init`. It has no
 * registry, version or integrity digest; `sourcePath` is an absolute path to
 * the authored directory, which the CLI never copies, moves or deletes.
 */
export interface LocalLockEntry {
  role: string;
  source: "local";
  sourcePath: string;
  installedAt?: string;
}

export type LockEntry = RegistryLockEntry | LocalLockEntry;

export interface LockFile {
  version: number;
  roles: LockEntry[];
}
