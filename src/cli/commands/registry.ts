import { defineCommand } from "citty";
import { join } from "node:path";
import { withSubcommandDispatch } from "../command-dispatch.ts";
import { loadConfig, updateConfig, loadLock } from "../config.ts";
import { isRegistryLockEntry } from "../lock-entries.ts";
import {
  clearRegistryCacheEntries,
  fetchRegistryManifest,
  listRegistryCaches,
} from "../registry-client.ts";
import {
  escapeErrorForDisplay,
  escapeForDisplay,
  formatUrlForDisplay,
  redactUrlForDisplay,
  sanitizeErrorForDisplay,
} from "../display-safety.ts";
import { assertSafePathSegment, getDataDir } from "../paths.ts";
import { effectiveRegistries, findRegistry, isBuiltinName } from "../sources.ts";
import { defaultRegistryName, parseRegistryUrl } from "../source-url.ts";
import { writeJson, writeStdoutLine, writeWarningLine } from "../support/output.ts";
import {
  confirmDestructiveAction,
  type DestructiveConfirmationOptions,
} from "../support/prompt.ts";
import { printField } from "../format.ts";
import { DEFAULT_GIT_BRANCH } from "../../constants.ts";
import type { SourceKind } from "../source-url.ts";
import type { RegistryEntry, RegistryLockEntry, RegistryManifest } from "../types.ts";
import type { ResolvedRegistry } from "../sources.ts";

const NAME_COLUMN = 18;

/** `git@host:path` — the scp-like form, which `new URL` cannot parse. */
const SCP_SOURCE_RE = /^git@[^/:\s]+:.+$/;

/** `scheme://` — a URL scheme, including one `new URL` itself cannot finish parsing (`https://`). */
const SCHEME_URL_RE = /^[A-Za-z][A-Za-z0-9+.\-]*:\/\//;

/**
 * Whether the value is shaped like a source URL at all — ANY scheme, not just
 * http(s), plus the scp-like `git@host:path` form. This is a well-formedness
 * predicate, not the detector's verdict, so the detector describes every value
 * that at least looks like a URL: `new URL` parses `ssh://`, `ftp://`,
 * `file://` and `mailto:` (and the detector rejects them by scheme), while
 * `https://` carries a scheme yet fails to parse and must reach the detector
 * too. Only input that is not a source URL in any recognizable form
 * (`not-a-url`, `registry.yaml`, an empty value) keeps the historical
 * `Invalid GitHub URL` message, which is otherwise false about both the host
 * and the problem.
 */
function isSourceUrlShape(url: string): boolean {
  if (typeof url !== "string") return false;
  const raw = url.trim();
  if (SCP_SOURCE_RE.test(raw)) return true;
  if (SCHEME_URL_RE.test(raw)) return true;
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

function parseSourceUrlOrThrow(url: string): string {
  try {
    return defaultRegistryName(url);
  } catch (err) {
    if (!isSourceUrlShape(url)) {
      throw new Error("Invalid GitHub URL. Expected: https://github.com/owner/repo");
    }
    const message = escapeForDisplay(err instanceof Error ? err.message : String(err));
    const safe = url === "" ? message : message.split(url).join(formatUrlForDisplay(url));
    throw new Error(escapeForDisplay(safe), { cause: sanitizeErrorForDisplay(err) });
  }
}

function safeRegistryNameOrThrow(rawName: string): string {
  try {
    assertSafePathSegment(rawName, "registry name");
  } catch (err) {
    throw new Error(escapeErrorForDisplay(err), { cause: sanitizeErrorForDisplay(err) });
  }
  return rawName;
}

function sourceKindOf(reg: RegistryEntry): SourceKind | undefined {
  try {
    return parseRegistryUrl(reg.url).kind;
  } catch {
    return undefined;
  }
}

interface RegistryJson {
  name: string;
  url: string;
  ref?: string;
  default?: boolean;
  builtin?: boolean;
}

function registryJson(reg: {
  name: string;
  url: string;
  ref?: string;
  default?: boolean;
  builtin?: boolean;
}): RegistryJson {
  return {
    name: reg.name,
    url: redactUrlForDisplay(reg.url),
    ...(reg.ref !== undefined ? { ref: reg.ref } : {}),
    ...(reg.default !== undefined ? { default: reg.default } : {}),
    ...(reg.builtin === true ? { builtin: true } : {}),
  };
}

function warningCollector(jsonOutput: boolean): {
  warnings: string[];
  warn: (message: string) => void;
} {
  const warnings: string[] = [];
  return {
    warnings,
    warn(message: string) {
      warnings.push(message);
      if (!jsonOutput) writeWarningLine(message);
    },
  };
}

export function registryListFn(json = false): void {
  const config = loadConfig();
  const registries = effectiveRegistries(config);

  if (json) {
    writeJson(
      registries.map((reg) => ({ ...reg, url: redactUrlForDisplay(reg.url) })),
    );
    return;
  }

  if (registries.length === 0) {
    writeStdoutLine("No role sources configured. Add one with 'rolebox registry add <url>'.");
    return;
  }

  writeStdoutLine("Registries:");
  for (const reg of registries) {
    // GitHub is the default kind, so only a non-github source is marked — the
    // GitHub line stays byte-identical to before.
    const kind = sourceKindOf(reg);
    const markers = [
      kind && kind !== "github" ? ` (${kind})` : "",
      reg.ref ? ` (ref: ${escapeForDisplay(reg.ref)})` : "",
      reg.default ? " (default)" : "",
      reg.builtin ? " (built-in)" : "",
    ].join("");
    writeStdoutLine(
      `  ${escapeForDisplay(reg.name).padEnd(NAME_COLUMN)} ${formatUrlForDisplay(reg.url)}${markers}`,
    );
  }
}

export interface RegistryAddOptions {
  /** Source name; defaults to the repository basename. */
  name?: string;
  /** Git branch or tag the manifest and tarball are read from. */
  ref?: string;
  /** Make the new source the default one for unprefixed role specs. */
  makeDefault?: boolean;
  /** Emit a machine-readable result document. */
  json?: boolean;
}

export async function registryAddFn(url: string, opts: RegistryAddOptions = {}): Promise<void> {
  const jsonOutput = opts.json === true;
  const warnings = warningCollector(jsonOutput);

  // The URL alone decides the source kind. Anything shaped like a source URL —
  // any scheme, including one the URL parser cannot finish (`https://`), or
  // the scp-like form — keeps the detector's own, actionable error (`unsupported
  // scheme "ssh"`, a hostname that is not a hostname, `expected an absolute
  // http(s) URL`). Only input that is not a source URL in any recognizable form
  // (for example `not-a-url`, `registry.yaml`, empty) keeps the historical
  // message, which would otherwise be false about both the host and the problem.
  const nameFromUrl = parseSourceUrlOrThrow(url);

  const providedName = opts.name?.trim();
  // A blank --name is rejected instead of silently falling back to the repo
  // basename; the validator owns the message.
  if (providedName === "") safeRegistryNameOrThrow(providedName);
  const name = providedName || nameFromUrl;
  safeRegistryNameOrThrow(name);

  const ref = opts.ref?.trim() || undefined;

  // Early duplicate check avoids a network round-trip; the locked mutation
  // below re-checks against the current file so concurrent adds cannot lose
  // each other's changes.
  const initialConfig = loadConfig();
  if (effectiveRegistries(initialConfig).some((r) => r.name === name)) {
    throw new Error(`Registry '${escapeForDisplay(name)}' is already configured`);
  }

  const entry: RegistryEntry = { name, url };
  if (ref) entry.ref = ref;

  // Validated with exactly one fetch: the manifest proves the repo publishes a
  // registry.yaml at this ref before anything is written to the config. The
  // fetch runs outside the config lock so a slow network call does not block
  // concurrent config mutations.
  let manifest: RegistryManifest;
  try {
    manifest = await fetchRegistryManifest(entry, ref, { noCache: true });
  } catch (err) {
    throw new Error(
      `Could not validate registry at ${formatUrlForDisplay(url)}: ${escapeErrorForDisplay(err)}`,
    );
  }

  if (manifest.name !== name) {
    warnings.warn(
      `Warning: the registry at ${formatUrlForDisplay(url)} declares the name '${escapeForDisplay(manifest.name)}', not '${escapeForDisplay(name)}'; keeping '${escapeForDisplay(name)}'. Pass --name to choose a different one.`,
    );
  }

  const duplicateUrl = updateConfig((config) => {
    if (effectiveRegistries(config).some((r) => r.name === name)) {
      throw new Error(`Registry '${escapeForDisplay(name)}' is already configured`);
    }
    const urlAlreadyUsed = effectiveRegistries(config).some((r) => r.url === url);
    if (opts.makeDefault) {
      for (const existing of config.registries) delete existing.default;
      entry.default = true;
    }
    config.registries.push(entry);
    return urlAlreadyUsed;
  });
  if (duplicateUrl) {
    warnings.warn(
      `Warning: another source already uses ${formatUrlForDisplay(url)}; adding '${escapeForDisplay(name)}' anyway (pin a branch with --ref to tell them apart).`,
    );
  }
  if (jsonOutput) {
    const saved = effectiveRegistries(loadConfig()).find((r) => r.name === name) ?? entry;
    writeJson({
      status: "added",
      registry: registryJson(saved),
      warnings: warnings.warnings,
    });
    return;
  }
  writeStdoutLine(
    `✓ Added registry '${escapeForDisplay(name)}' (${formatUrlForDisplay(url)})${opts.makeDefault ? " as the default source" : ""}`,
  );
}

export interface RegistryUpdateOptions {
  url?: string;
  ref?: string;
  /** Remove the pinned ref (read the default branch). */
  clearRef?: boolean;
  /** Rename the source. */
  newName?: string;
  json?: boolean;
}

interface RegistrySnapshot {
  name: string;
  url: string;
  ref?: string;
  default?: boolean;
  builtin: boolean;
}

function snapshotOf(reg: ResolvedRegistry): RegistrySnapshot {
  return {
    name: reg.name,
    url: reg.url,
    ...(reg.ref !== undefined ? { ref: reg.ref } : {}),
    ...(reg.default !== undefined ? { default: reg.default } : {}),
    builtin: reg.builtin,
  };
}

interface RegistryUpdateOutcome {
  previous: RegistrySnapshot;
  registry: RegistrySnapshot;
  renamedFrom?: string;
  warnings: string[];
  installedRolesFromOldName: Array<{ role: string; version: string }>;
}

async function updateRegistrySource(
  name: string,
  changes: {
    url?: string;
    ref?: string;
    clearRef?: boolean;
    newName?: string;
  },
): Promise<RegistryUpdateOutcome> {
  const hasUrl = changes.url !== undefined;
  const hasRef = changes.ref !== undefined;
  const clearRef = changes.clearRef === true;
  const hasName = changes.newName !== undefined;

  if (!hasUrl && !hasRef && !clearRef && !hasName) {
    throw new Error("Provide at least one of --url, --ref, --clear-ref or --name.");
  }
  if (hasRef && clearRef) {
    throw new Error("`--ref` and `--clear-ref` cannot be used together.");
  }

  let requestedRef: string | undefined;
  if (hasRef) {
    requestedRef = changes.ref!.trim();
    if (requestedRef === "") {
      throw new Error("--ref cannot be blank; pass --clear-ref to remove the pinned ref.");
    }
  }

  let requestedName: string | undefined;
  if (hasName) {
    requestedName = changes.newName!.trim();
    safeRegistryNameOrThrow(requestedName);
  }

  const initialConfig = loadConfig();
  const current = findRegistry(initialConfig, name);
  if (!current) {
    throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
  }

  if (hasUrl) {
    parseSourceUrlOrThrow(changes.url!);
  }

  const nextUrl = hasUrl ? changes.url! : current.url;
  const nextRef = clearRef ? undefined : requestedRef !== undefined ? requestedRef : current.ref;
  const nextName = requestedName ?? name;
  const urlChanged = nextUrl !== current.url;
  const refChanged = nextRef !== current.ref;
  const nameChanged = nextName !== name;

  if (nameChanged) {
    if (current.builtin) {
      throw new Error(`Cannot rename the built-in registry '${escapeForDisplay(name)}'`);
    }
    if (effectiveRegistries(initialConfig).some((r) => r.name === nextName)) {
      throw new Error(`Registry '${escapeForDisplay(nextName)}' is already configured`);
    }
  }

  const warnings: string[] = [];
  if (urlChanged || refChanged) {
    const candidate: RegistryEntry = {
      name: nextName,
      url: nextUrl,
      ...(nextRef !== undefined ? { ref: nextRef } : {}),
    };
    let manifest: RegistryManifest;
    try {
      manifest = await fetchRegistryManifest(candidate, nextRef, { noCache: true });
    } catch (err) {
      throw new Error(
        `Could not validate registry at ${formatUrlForDisplay(nextUrl)}: ${escapeErrorForDisplay(err)}`,
      );
    }
    if (manifest.name !== nextName) {
      warnings.push(
        `Warning: the registry at ${formatUrlForDisplay(nextUrl)} declares the name '${escapeForDisplay(manifest.name)}', not '${escapeForDisplay(nextName)}'; keeping '${escapeForDisplay(nextName)}'.`,
      );
    }
    if (urlChanged && effectiveRegistries(initialConfig).some((r) => r.name !== name && r.url === nextUrl)) {
      warnings.push(
        `Warning: another source already uses ${formatUrlForDisplay(nextUrl)}; updating '${escapeForDisplay(nextName)}' anyway.`,
      );
    }
  }

  updateConfig((config) => {
    const live = findRegistry(config, name);
    if (!live) {
      throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
    }
    if (live.url !== current.url || live.ref !== current.ref || live.name !== current.name) {
      throw new Error(
        `Registry '${escapeForDisplay(name)}' changed while updating; retry the command.`,
      );
    }
    if (nameChanged && effectiveRegistries(config).some((r) => r.name === nextName)) {
      throw new Error(`Registry '${escapeForDisplay(nextName)}' is already configured`);
    }
    let entry = config.registries.find((r) => r.name === name);
    if (!entry) {
      if (!isBuiltinName(name) || !live.builtin) {
        throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
      }
      entry = { name: live.name, url: live.url };
      if (live.ref !== undefined) entry.ref = live.ref;
      config.registries.unshift(entry);
    }
    entry.name = nextName;
    entry.url = nextUrl;
    if (nextRef !== undefined) entry.ref = nextRef;
    else delete entry.ref;
  });

  const updated = findRegistry(loadConfig(), nextName);
  if (!updated) {
    throw new Error(`Registry '${escapeForDisplay(nextName)}' not found after update`);
  }

  let installedRolesFromOldName: Array<{ role: string; version: string }> = [];
  if (nameChanged) {
    installedRolesFromOldName = loadLock().roles
      .filter((entry) => isRegistryLockEntry(entry) && entry.registry === name)
      .map((entry) => ({ role: entry.role, version: isRegistryLockEntry(entry) ? entry.version : "" }));
    if (installedRolesFromOldName.length > 0) {
      warnings.push(
        `Warning: ${installedRolesFromOldName.length} role(s) from '${escapeForDisplay(name)}' are still installed under the old source name. Reinstall them from '${escapeForDisplay(nextName)}' or uninstall them explicitly.`,
      );
    }
  }

  return {
    previous: snapshotOf(current),
    registry: snapshotOf(updated),
    ...(nameChanged ? { renamedFrom: name } : {}),
    warnings,
    installedRolesFromOldName,
  };
}

export async function registryUpdateFn(
  name: string,
  opts: RegistryUpdateOptions = {},
): Promise<void> {
  const jsonOutput = opts.json === true;
  const outcome = await updateRegistrySource(name, {
    url: opts.url,
    ref: opts.ref,
    clearRef: opts.clearRef,
    newName: opts.newName,
  });
  for (const warning of outcome.warnings) {
    if (!jsonOutput) writeWarningLine(warning);
  }
  if (jsonOutput) {
    writeJson({
      status: "updated",
      previous: registryJson(outcome.previous),
      registry: registryJson(outcome.registry),
      ...(outcome.renamedFrom !== undefined ? { renamedFrom: outcome.renamedFrom } : {}),
      warnings: outcome.warnings,
      ...(outcome.installedRolesFromOldName.length > 0
        ? { installedRolesFromOldName: outcome.installedRolesFromOldName }
        : {}),
    });
    return;
  }
  const renamed = outcome.renamedFrom !== undefined
    ? ` (was '${escapeForDisplay(outcome.renamedFrom)}')`
    : "";
  const refPart = outcome.registry.ref !== undefined
    ? `, ref: ${escapeForDisplay(outcome.registry.ref)}`
    : "";
  writeStdoutLine(
    `✓ Updated registry '${escapeForDisplay(outcome.registry.name)}' (${formatUrlForDisplay(outcome.registry.url)}${refPart})${renamed}`,
  );
}

export async function registryRefFn(
  name: string,
  ref: string | undefined,
  options: { clear?: boolean; json?: boolean } = {},
): Promise<void> {
  if (options.clear === true && ref !== undefined) {
    throw new Error("Pass either a ref or --clear, not both.");
  }
  if (options.clear !== true && (ref === undefined || ref.trim() === "")) {
    throw new Error("A ref is required (or pass --clear to remove the pinned ref).");
  }
  const outcome = await updateRegistrySource(
    name,
    options.clear === true ? { clearRef: true } : { ref: ref! },
  );
  const jsonOutput = options.json === true;
  for (const warning of outcome.warnings) {
    if (!jsonOutput) writeWarningLine(warning);
  }
  if (jsonOutput) {
    writeJson({
      status: options.clear === true ? "ref-cleared" : "ref-set",
      registry: registryJson(outcome.registry),
      previousRef: outcome.previous.ref ?? null,
      ref: outcome.registry.ref ?? null,
      warnings: outcome.warnings,
    });
    return;
  }
  if (options.clear === true) {
    writeStdoutLine(
      `✓ Cleared pinned ref for registry '${escapeForDisplay(outcome.registry.name)}' (now reads ${DEFAULT_GIT_BRANCH})`,
    );
  } else {
    writeStdoutLine(
      `✓ Registry '${escapeForDisplay(outcome.registry.name)}' now uses ref '${escapeForDisplay(outcome.registry.ref ?? "")}'`,
    );
  }
}

export function registryShowFn(name: string, json = false): void {
  const config = loadConfig();
  const current = findRegistry(config, name);
  if (!current) {
    throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
  }
  const cacheEntries = listRegistryCaches(effectiveRegistries(config));
  const currentBranch = current.ref ?? DEFAULT_GIT_BRANCH;
  const cache = cacheEntries.find(
    (entry) => entry.configured && entry.registry === name && entry.branch === currentBranch,
  ) ?? null;
  const installedRoles = loadLock().roles
    .filter((entry): entry is RegistryLockEntry => isRegistryLockEntry(entry) && entry.registry === name)
    .map((entry) => ({ role: entry.role, version: entry.version }));
  const details = {
    name: current.name,
    url: redactUrlForDisplay(current.url),
    ...(current.ref !== undefined ? { ref: current.ref } : {}),
    default: current.default === true,
    builtin: current.builtin,
    ...(sourceKindOf(current) !== undefined ? { kind: sourceKindOf(current)! } : {}),
    cache,
    installedRoles,
  };

  if (json) {
    writeJson(details);
    return;
  }

  writeStdoutLine("");
  writeStdoutLine(`Registry: ${escapeForDisplay(details.name)}`);
  printField("URL", formatUrlForDisplay(current.url));
  printField("Ref", current.ref !== undefined ? escapeForDisplay(current.ref) : `(default branch: ${DEFAULT_GIT_BRANCH})`);
  if (details.kind !== undefined) printField("Kind", details.kind);
  printField("Default", details.default ? "yes" : "no");
  printField("Built-in", details.builtin ? "yes" : "no");
  if (cache === null) {
    printField("Cache", "(not cached for this ref; run `rolebox registry refresh " + escapeForDisplay(name) + "`)");
  } else {
    const parts = [
      `${cache.roles ?? "?"} role(s)`,
      `${cache.bytes} bytes`,
      cache.cachedAt !== undefined ? `cached ${escapeForDisplay(cache.cachedAt)}` : "",
    ].filter((part) => part !== "");
    printField("Cache", `${escapeForDisplay(cache.path)} (${parts.join(", ")})`);
  }
  printField(
    "Installed roles",
    installedRoles.length > 0
      ? installedRoles
          .map((entry) => `${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}`)
          .join(", ")
      : "(none)",
  );
  writeStdoutLine("");
}

export async function registryRefreshFn(name: string, options: { json?: boolean } = {}): Promise<void> {
  const config = loadConfig();
  const current = findRegistry(config, name);
  if (!current) {
    throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
  }
  let manifest: RegistryManifest;
  try {
    manifest = await fetchRegistryManifest(current, current.ref, { noCache: true });
  } catch (error) {
    throw new Error(
      `Could not refresh registry '${escapeForDisplay(name)}': ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }
  const roleCount = Object.keys(manifest.roles).length;
  if (options.json === true) {
    writeJson({
      status: "refreshed",
      registry: registryJson(current),
      manifest: {
        name: manifest.name,
        description: manifest.description,
        roleCount,
      },
    });
    return;
  }
  const refPart = current.ref !== undefined ? `, ref: ${escapeForDisplay(current.ref)}` : "";
  writeStdoutLine(
    `✓ Refreshed registry '${escapeForDisplay(name)}' (${formatUrlForDisplay(current.url)}${refPart}) — ${roleCount} role(s)`,
  );
}

export function registryCacheListFn(json = false): void {
  const config = loadConfig();
  const cacheRoot = join(getDataDir(), "cache");
  const entries = listRegistryCaches(effectiveRegistries(config));
  if (json) {
    writeJson({ cacheRoot, entries });
    return;
  }
  if (entries.length === 0) {
    writeStdoutLine("No cached registry manifests.");
    return;
  }
  writeStdoutLine(`Cached registry manifests (${escapeForDisplay(cacheRoot)}):`);
  for (const entry of entries) {
    const label = entry.registry !== undefined ? escapeForDisplay(entry.registry) : dimEntry(entry.dirName);
    const markers = [
      `branch: ${escapeForDisplay(entry.branch)}`,
      entry.roles !== undefined ? `${entry.roles} role(s)` : "unreadable manifest",
      `${entry.bytes} bytes`,
      entry.configured ? "configured" : "stale/unknown",
    ].join(", ");
    writeStdoutLine(`  ${label.padEnd(NAME_COLUMN)} ${markers}  ${escapeForDisplay(entry.path)}`);
  }
}

function dimEntry(value: string): string {
  return escapeForDisplay(value);
}

export interface RegistryCacheClearOptions {
  name?: string;
  all?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

export function registryCacheClearFn(options: RegistryCacheClearOptions): void {
  if (options.all === true && options.name !== undefined) {
    throw new Error("Pass either a registry name or --all, not both.");
  }
  if (options.all !== true && options.name === undefined) {
    throw new Error("Specify a registry name or pass --all to clear the registry cache.");
  }
  const config = loadConfig();
  const effective = effectiveRegistries(config);
  let entries = listRegistryCaches(effective);
  if (options.all !== true) {
    const name = options.name ?? "";
    const configured = findRegistry(config, name);
    entries = entries.filter((entry) => entry.registry === name || (configured !== undefined && entry.configured && entry.registry === name));
    if (configured === undefined && entries.length === 0) {
      throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
    }
  }
  const dryRun = options.dryRun === true;
  const result = clearRegistryCacheEntries(entries, { dryRun });
  if (options.json === true) {
    writeJson({
      status: dryRun ? "dry-run" : "cleared",
      dryRun,
      removed: result.removed,
      freedBytes: result.freedBytes,
    });
    return;
  }
  if (result.removed.length === 0) {
    writeStdoutLine("No registry cache entries to clear.");
    return;
  }
  if (dryRun) {
    writeStdoutLine(
      `Dry run: would remove ${result.removed.length} registry cache entr${result.removed.length === 1 ? "y" : "ies"} (${result.freedBytes} bytes).`,
    );
  } else {
    writeStdoutLine(
      `Cleared ${result.removed.length} registry cache entr${result.removed.length === 1 ? "y" : "ies"} (${result.freedBytes} bytes).`,
    );
  }
  for (const removed of result.removed) {
    const label = removed.registry !== undefined ? `${escapeForDisplay(removed.registry)} (${escapeForDisplay(removed.branch)})` : escapeForDisplay(removed.branch);
    writeStdoutLine(`  ${label} ${escapeForDisplay(removed.path)}`);
  }
}

export function registryRemoveFn(name: string, options: { json?: boolean } = {}): void {
  const jsonOutput = options.json === true;
  // The built-in source stays available even when it is not written in the
  // file, so removing it is refused before the not-found lookup.
  if (isBuiltinName(name)) {
    throw new Error(
      `Cannot remove default registry '${escapeForDisplay(name)}' — it is the built-in role source and stays available; add your own with 'rolebox registry add <url>'`,
    );
  }

  updateConfig((config) => {
    const index = config.registries.findIndex((r) => r.name === name);
    if (index === -1) {
      throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
    }
    config.registries.splice(index, 1);
  });

  const lock = loadLock();
  const affected = lock.roles.filter(
    (entry): entry is RegistryLockEntry =>
      isRegistryLockEntry(entry) && entry.registry === name,
  );
  if (jsonOutput) {
    const warnings = affected.length > 0
      ? [`Warning: ${affected.length} role(s) from '${escapeForDisplay(name)}' are still installed. Use 'rolebox uninstall ${escapeForDisplay(name)}:<role>' to remove them.`]
      : [];
    writeJson({
      status: "removed",
      registry: name,
      installedRoles: affected.map((entry) => ({ role: entry.role, version: entry.version })),
      warnings,
    });
    return;
  }
  writeStdoutLine(`✓ Removed registry '${escapeForDisplay(name)}'`);

  if (affected.length > 0) {
    writeWarningLine(
      `Warning: ${affected.length} role(s) from '${escapeForDisplay(name)}' are still installed. Use 'rolebox uninstall ${escapeForDisplay(name)}:<role>' to remove them.`,
    );
  }
}

export function registryDefaultFn(name: string, options: { json?: boolean } = {}): void {
  updateConfig((config) => {
    if (!effectiveRegistries(config).some((r) => r.name === name)) {
      throw new Error(`Registry '${escapeForDisplay(name)}' not found`);
    }

    const entry = config.registries.find((r) => r.name === name);
    for (const existing of config.registries) delete existing.default;
    // The built-in is not necessarily in the file: clearing every file-level
    // default is what makes it the effective default again.
    if (entry) entry.default = true;
  });
  if (options.json === true) {
    writeJson({ status: "default", registry: name });
    return;
  }
  writeStdoutLine(`✓ '${escapeForDisplay(name)}' is now the default source`);
}

function withJsonFlag(enabled: boolean | undefined): Partial<DestructiveConfirmationOptions> {
  return enabled === true ? { isInteractive: () => false } : {};
}

const registryList = defineCommand({
  meta: { name: "list", description: "Show all configured role sources" },
  args: {
    json: { type: "boolean", description: "Output as JSON" },
  },
  run({ args }) { registryListFn(args.json ?? false); },
});

const registryAdd = defineCommand({
  meta: { name: "add", description: "Add a role source" },
  args: {
    url: { type: "positional", description: "GitHub/GitLab project URL or registry.yaml URL", required: true },
    name: { type: "string", description: "Source name (defaults to the repository name)" },
    ref: { type: "string", description: "Git branch or tag to read the registry from" },
    default: { type: "boolean", description: "Make this the default source" },
    json: { type: "boolean", description: "Output the added source as JSON" },
  },
  async run({ args }) {
    await registryAddFn(args.url, {
      name: args.name,
      ref: args.ref,
      makeDefault: args.default,
      json: args.json,
    });
  },
});

const registryUpdate = defineCommand({
  meta: { name: "update", description: "Update an existing role source" },
  args: {
    registry: { type: "positional", description: "Source name to update", required: true },
    url: { type: "string", description: "New GitHub/GitLab project URL or registry.yaml URL" },
    ref: { type: "string", description: "New git branch or tag to read the registry from" },
    "clear-ref": { type: "boolean", description: "Remove the pinned ref (read the default branch)" },
    name: { type: "string", description: "New source name" },
    json: { type: "boolean", description: "Output the updated source as JSON" },
  },
  async run({ args }) {
    await registryUpdateFn(args.registry, {
      url: args.url,
      ref: args.ref,
      clearRef: args["clear-ref"],
      newName: args.name,
      json: args.json,
    });
  },
});

const registryRef = defineCommand({
  meta: { name: "ref", description: "Set or clear the git ref of a role source" },
  args: {
    name: { type: "positional", description: "Source name", required: true },
    ref: { type: "positional", description: "Git branch or tag to read from", required: false },
    clear: { type: "boolean", description: "Remove the pinned ref (read the default branch)" },
    json: { type: "boolean", description: "Output the updated source as JSON" },
  },
  async run({ args }) {
    await registryRefFn(args.name, args.ref, {
      clear: args.clear,
      json: args.json,
    });
  },
});

const registryShow = defineCommand({
  meta: { name: "show", description: "Show details of one role source" },
  args: {
    name: { type: "positional", description: "Source name", required: true },
    json: { type: "boolean", description: "Output details as JSON" },
  },
  run({ args }) { registryShowFn(args.name, args.json ?? false); },
});

const registryRefresh = defineCommand({
  meta: { name: "refresh", description: "Refresh a source's cached manifest from the network" },
  args: {
    name: { type: "positional", description: "Source name", required: true },
    json: { type: "boolean", description: "Output the refreshed manifest summary as JSON" },
  },
  async run({ args }) {
    await registryRefreshFn(args.name, { json: args.json });
  },
});

const registryCacheList = defineCommand({
  meta: { name: "list", description: "List cached registry manifests" },
  args: {
    json: { type: "boolean", description: "Output cache entries as JSON" },
  },
  run({ args }) { registryCacheListFn(args.json ?? false); },
});

const registryCacheClear = defineCommand({
  meta: { name: "clear", description: "Remove cached registry manifests" },
  args: {
    name: { type: "positional", description: "Source name to clear (omit with --all)", required: false },
    all: { type: "boolean", description: "Clear every cached registry manifest" },
    "dry-run": { type: "boolean", description: "Preview what would be removed without deleting files" },
    yes: { type: "boolean", alias: ["y"], description: "Skip confirmation (required in non-TTY or --json runs)" },
    json: { type: "boolean", description: "Output the cache clear result as JSON" },
  },
  async run({ args }) {
    const dryRun = args["dry-run"] === true;
    const jsonOutput = args.json === true;
    if (args.all === true && args.name !== undefined) {
      throw new Error("Pass either a registry name or --all, not both.");
    }
    if (args.all !== true && args.name === undefined) {
      throw new Error("Specify a registry name or pass --all to clear the registry cache.");
    }
    if (!dryRun) {
      const confirmed = await confirmDestructiveAction({
        yes: args.yes === true,
        message: args.all === true
          ? "Clear all cached registry manifests?"
          : `Clear cached manifest for registry ${escapeForDisplay(args.name ?? "")}?`,
        nonInteractiveMessage: jsonOutput
          ? "`registry cache clear --json` is non-interactive; re-run with --yes to clear cache files or --dry-run to preview."
          : "registry cache clear requires an interactive terminal for confirmation. Re-run with --yes to clear cache files or --dry-run to preview.",
        ...withJsonFlag(jsonOutput),
      });
      if (!confirmed) return;
    }
    registryCacheClearFn({
      name: args.name,
      all: args.all,
      dryRun,
      json: jsonOutput,
    });
  },
});

const registryCache = withSubcommandDispatch(defineCommand({
  meta: { name: "cache", description: "Inspect or clear cached registry manifests" },
  subCommands: {
    list: registryCacheList,
    clear: registryCacheClear,
  },
  default: "list",
}));

const registryRemove = defineCommand({
  meta: { name: "remove", description: "Remove a role source" },
  args: {
    name: { type: "positional", description: "Source name to remove", required: true },
    yes: {
      type: "boolean",
      alias: ["y"],
      description: "Skip the confirmation prompt (required when stdin is not a TTY)",
    },
    json: {
      type: "boolean",
      description: "Output the removed source as JSON (requires --yes)",
    },
  },
  async run({ args }) {
    const jsonOutput = args.json === true;
    const confirmed = await confirmDestructiveAction({
      yes: args.yes === true,
      message: `Remove role source ${escapeForDisplay(args.name)}?`,
      nonInteractiveMessage: jsonOutput
        ? "`registry remove --json` is non-interactive; re-run with --yes to remove the source."
        : "registry remove requires an interactive terminal for confirmation. Re-run with --yes to remove the source.",
      ...withJsonFlag(jsonOutput),
    });
    if (!confirmed) return;
    registryRemoveFn(args.name, { json: jsonOutput });
  },
});

const registryDefault = defineCommand({
  meta: { name: "default", description: "Set the default role source" },
  args: {
    name: { type: "positional", description: "Source name to make the default", required: true },
    json: { type: "boolean", description: "Output the default source as JSON" },
  },
  run({ args }) { registryDefaultFn(args.name, { json: args.json }); },
});

export default withSubcommandDispatch(defineCommand({
  meta: {
    name: "registry",
    description: "Manage role sources (list, add, show, update, ref, refresh, remove, default, cache)",
  },
  subCommands: {
    list: registryList,
    add: registryAdd,
    show: registryShow,
    update: registryUpdate,
    ref: registryRef,
    refresh: registryRefresh,
    remove: registryRemove,
    default: registryDefault,
    cache: registryCache,
  },
  default: "list",
}));
