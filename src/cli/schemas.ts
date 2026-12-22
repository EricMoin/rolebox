import { isAbsolute, parse, resolve } from "node:path";
import { load, YAMLException } from "js-yaml";
import { escapeErrorForDisplay, sanitizeTextForDisplay } from "./display-safety.ts";
import type {
  RegistryManifest,
  RegistryManifestRole,
  RoleboxConfig,
  LockFile,
  LockEntry,
} from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/** Upper bound on the roles one registry manifest may declare. */
const MAX_MANIFEST_ROLES = 10_000;

export function parseRegistryManifest(data: unknown): RegistryManifest {
  if (!isRecord(data)) {
    throw new Error("Registry manifest must be a non-null object");
  }

  if (!isString(data.name)) {
    throw new Error("Registry manifest: 'name' must be a string");
  }

  if (!isString(data.description)) {
    throw new Error("Registry manifest: 'description' must be a string");
  }

  if (!isString(data.url)) {
    throw new Error("Registry manifest: 'url' must be a string");
  }

  if (!isRecord(data.roles)) {
    throw new Error("Registry manifest: 'roles' must be an object");
  }

  // The byte cap on the manifest body is the first bound on a hostile
  // manifest; this is the second, so a huge role table is refused before the
  // client copies it entry by entry.
  const roleIds = Object.keys(data.roles);
  if (roleIds.length > MAX_MANIFEST_ROLES) {
    throw new Error(
      `Registry manifest: 'roles' declares ${roleIds.length} roles, more than the ${MAX_MANIFEST_ROLES}-role limit; refusing to parse it`,
    );
  }

  // A null-prototype map: an own key like `__proto__` on a normal object
  // literal would replace the map's prototype instead of adding an entry, and
  // a lookup like `roles["toString"]` would find Object.prototype. Reserved
  // prototype keys are refused up front so the shape is explicit.
  const roles = Object.create(null) as Record<string, RegistryManifestRole>;

  for (const [roleId, roleEntry] of Object.entries(data.roles)) {
    if (roleId === "__proto__" || roleId === "constructor" || roleId === "prototype") {
      throw new Error(
        `Registry manifest: role id '${sanitizeTextForDisplay(roleId)}' is reserved; refusing to publish a role under a prototype key`,
      );
    }
    if (!isRecord(roleEntry)) {
      throw new Error(`Registry manifest: role '${sanitizeTextForDisplay(roleId)}' must be an object`);
    }

    if (!isString(roleEntry.version)) {
      throw new Error(`Registry manifest: role '${sanitizeTextForDisplay(roleId)}' must have a string 'version'`);
    }

    if (!isString(roleEntry.description)) {
      throw new Error(`Registry manifest: role '${sanitizeTextForDisplay(roleId)}' must have a string 'description'`);
    }

    if (!isStringArray(roleEntry.tags)) {
      throw new Error(`Registry manifest: role '${sanitizeTextForDisplay(roleId)}' must have an array of strings 'tags'`);
    }

    // Optional manifest-declared integrity digest (e.g. "sha256-<hex>"). When
    // present, install/update verify the computed digest against it; when
    // absent, the computed digest is surfaced and recorded without a check.
    const role: RegistryManifestRole = {
      version: roleEntry.version,
      description: roleEntry.description,
      tags: roleEntry.tags,
    };
    if (roleEntry.integrity !== undefined) {
      if (!isString(roleEntry.integrity)) {
        throw new Error(`Registry manifest: role '${sanitizeTextForDisplay(roleId)}' 'integrity' must be a string if present`);
      }
      role.integrity = roleEntry.integrity;
    }

    // Optional per-role archive location: `http` sources read the role from it
    // (absolute, else relative to the manifest URL) instead of the conventional
    // `roles/<roleId>@<version>.tar.gz` path.
    if (roleEntry.archive !== undefined) {
      if (!isString(roleEntry.archive)) {
        throw new Error(`Registry manifest: role '${sanitizeTextForDisplay(roleId)}' 'archive' must be a string if present`);
      }
      role.archive = roleEntry.archive;
    }

    roles[roleId] = role;
  }

  return { name: data.name, description: data.description, url: data.url, roles };
}

export function parseConfig(data: unknown): RoleboxConfig {
  if (!isRecord(data)) {
    throw new Error("Config must be a non-null object");
  }

  if (!Array.isArray(data.registries)) {
    throw new Error("Config: 'registries' must be an array");
  }

  const registries = data.registries.map((entry: unknown, index: number) => {
    if (!isRecord(entry)) {
      throw new Error(`Config: registries[${index}] must be an object`);
    }

    if (!isString(entry.name)) {
      throw new Error(`Config: registries[${index}] must have a string 'name'`);
    }

    if (!isString(entry.url)) {
      throw new Error(`Config: registries[${index}] must have a string 'url'`);
    }

    const result: { name: string; url: string; ref?: string; default?: boolean } = {
      name: entry.name,
      url: entry.url,
    };

    // `kind` was an explicit override; the source kind is detected from `url`
    // now, so a leftover key is refused with the migration rather than ignored.
    if (entry.kind !== undefined) {
      throw new Error(
        `Config: registries[${index}].kind is no longer supported — the source kind is detected from 'url' (a GitLab project URL with '/-/', or a .yaml manifest URL)`,
      );
    }

    if (entry.ref !== undefined) {
      if (!isString(entry.ref)) {
        throw new Error(`Config: registries[${index}].ref must be a string`);
      }
      result.ref = entry.ref;
    }

    if (entry.default !== undefined) {
      if (!isBoolean(entry.default)) {
        throw new Error(`Config: registries[${index}].default must be a boolean`);
      }
      result.default = entry.default;
    }

    return result;
  });

  return { registries };
}

export function parseLockFile(data: unknown): LockFile {
  if (!isRecord(data)) {
    throw new Error("Lock file must be a non-null object");
  }

  if (data.version !== 1) {
    throw new Error("Lock file: 'version' must be 1");
  }

  if (!Array.isArray(data.roles)) {
    throw new Error("Lock file: 'roles' must be an array");
  }

  const roles: LockEntry[] = data.roles.map((entry: unknown, index: number) => {
    if (!isRecord(entry)) {
      throw new Error(`Lock file: roles[${index}] must be an object`);
    }

    if (!isString(entry.role)) {
      throw new Error(`Lock file: roles[${index}] must have a string 'role'`);
    }

    if (entry.source !== undefined && entry.source !== "registry" && entry.source !== "local") {
      throw new Error(`Lock file: roles[${index}] 'source' must be "registry" or "local"`);
    }

    if (entry.source === "local") {
      if (!isString(entry.sourcePath)) {
        throw new Error(`Lock file: roles[${index}] must have a string 'sourcePath'`);
      }
      if (entry.sourcePath.includes("\0") || !isAbsolute(entry.sourcePath)) {
        throw new Error(`Lock file: roles[${index}] 'sourcePath' must be an absolute path`);
      }
      const resolvedSource = resolve(entry.sourcePath);
      if (resolvedSource === parse(resolvedSource).root) {
        throw new Error(`Lock file: roles[${index}] 'sourcePath' must not be the filesystem root`);
      }
      if (entry.installedAt !== undefined && !isString(entry.installedAt)) {
        throw new Error(`Lock file: roles[${index}] 'installedAt' must be a string if present`);
      }
      return {
        role: entry.role,
        source: "local",
        sourcePath: entry.sourcePath,
        ...(entry.installedAt !== undefined ? { installedAt: entry.installedAt } : {}),
      };
    }

    const requiredFields: Array<{ field: string; label: string }> = [
      { field: "registry", label: "registry" },
      { field: "version", label: "version" },
      { field: "installedAt", label: "installedAt" },
      { field: "integrity", label: "integrity" },
    ];

    for (const { field, label } of requiredFields) {
      if (!isString(entry[field])) {
        throw new Error(`Lock file: roles[${index}] must have a string '${label}'`);
      }
    }

    return {
      role: entry.role,
      registry: entry.registry as string,
      version: entry.version as string,
      installedAt: entry.installedAt as string,
      integrity: entry.integrity as string,
    };
  });

  return { version: 1, roles };
}

/**
 * Parse one YAML document, replacing js-yaml's exception with a display-safe
 * error.
 *
 * js-yaml embeds a windowed copy of the offending source line in
 * `YAMLException.message` (see its `snippet` helper). That snippet can expose
 * URL userinfo credentials from role.yaml/config files and — because the
 * window is truncated — may not even contain the URL scheme, so display-layer
 * redaction cannot reliably catch it. Keep the parser's reason and position,
 * drop the snippet and the original mark/buffer entirely.
 */
export function parseYamlDocument(yaml: string): unknown {
  try {
    return load(yaml);
  } catch (error) {
    throw yamlParseErrorForDisplay(error);
  }
}

function yamlParseErrorForDisplay(error: unknown): Error {
  if (error instanceof YAMLException) {
    const reason = sanitizeTextForDisplay(error.reason);
    const mark = error.mark;
    const where = mark && typeof mark.line === "number" && typeof mark.column === "number"
      ? ` (line ${mark.line + 1}, column ${mark.column + 1})`
      : "";
    const safe = new Error(`invalid YAML: ${reason}${where}`);
    safe.name = "YAMLException";
    return safe;
  }
  return new Error(`invalid YAML: ${escapeErrorForDisplay(error)}`);
}

export function parseRegistryManifestFromYaml(yaml: string): RegistryManifest {
  const data = parseYamlDocument(yaml);
  return parseRegistryManifest(data);
}

export function parseConfigFromYaml(yaml: string): RoleboxConfig {
  const data = parseYamlDocument(yaml);
  return parseConfig(data);
}

export function parseLockFileFromYaml(yaml: string): LockFile {
  const data = parseYamlDocument(yaml);
  return parseLockFile(data);
}
