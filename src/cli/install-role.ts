/**
 * Shared verified-role placement transaction used by install and update.
 *
 * Download → integrity check → staging → backup/swap → lock write is one
 * boundary: on any failure the previously installed copy and lock entry are
 * left as they were, and every temporary tree is cleaned up best-effort.
 *
 * @module
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { addToLock } from "./config.ts";
import { parseYamlDocument } from "./schemas.ts";
import { updateRoleModelFile, validateModelId } from "./role-models.ts";
import { downloadRole, computeIntegrity } from "./registry-client.ts";
import { getRolePath } from "./paths.ts";
import { ensureWritableDir, moveDir, removeTreeBestEffort } from "./fs-utils.ts";
import { escapeErrorForDisplay, escapeForDisplay, sanitizeErrorForDisplay } from "./display-safety.ts";
import type { DownloadProgress } from "./download-progress.ts";
import type { RegistryLockEntry, RegistryEntry } from "./types.ts";

export interface InstallVerifiedRoleInput {
  /** Source used for the archive download. */
  registry: RegistryEntry;
  registryName: string;
  roleId: string;
  version: string;
  expectedIntegrity?: string;
  archivePath?: string;
  /** Existing lock entry for the same (registry, role), for old-version cleanup. */
  existing?: RegistryLockEntry;
  progress?: DownloadProgress;
  /** Only affects the legacy error wording. */
  operation: "install" | "update";
}

export interface CarriedOverModel {
  /** The configured model preserved from the previously installed role.yaml. */
  model: string;
  /** The model the new install's role.yaml declared before the carry-over. */
  replacedModel?: string;
}

export interface InstallVerifiedRoleResult {
  integrity: string;
  targetDir: string;
  removedOldPath?: string;
  /** Set when an old version directory could not be removed (warning material). */
  oldVersionRemovalFailed?: string;
  /** Present when a user-configured model was carried into the new install. */
  carriedOverModel?: CarriedOverModel;
}

/** Best-effort read of a role.yaml's top-level valid `model` value. */
function readConfiguredModel(roleYamlPath: string): string | undefined {
  try {
    const raw = readFileSync(roleYamlPath, "utf-8");
    const doc = parseYamlDocument(raw);
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return undefined;
    const model = (doc as Record<string, unknown>).model;
    if (typeof model !== "string") return undefined;
    const validated = validateModelId(model);
    return validated.ok ? validated.value : undefined;
  } catch {
    return undefined;
  }
}

function uniqueSiblingPath(targetDir: string, roleId: string, version: string, kind: string): string {
  const parent = dirname(targetDir);
  for (;;) {
    const candidate = join(
      parent,
      `.${roleId}@${version}.${kind}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`,
    );
    if (lstatSync(candidate, { throwIfNoEntry: false }) === undefined) return candidate;
  }
}

/**
 * Install one already-resolved and downloaded role version transactionally.
 */
export async function installVerifiedRole(
  input: InstallVerifiedRoleInput,
): Promise<InstallVerifiedRoleResult> {
  const { registry, registryName, roleId, version, existing, progress } = input;
  const roleLabel = escapeForDisplay(roleId);
  const versionLabel = escapeForDisplay(version);
  // Progress consumers are a terminal sink: give them the already-safe form
  // (role ids/versions can come from a manifest or a lock file).
  const asset = `${roleLabel}@${versionLabel}`;
  const assetLabel = asset;
  const refuseVerb = input.operation === "install" ? "install" : "update";

  let extractedDir: string | undefined;
  let staging: string | undefined;
  let backup: string | undefined;
  let targetDir: string | undefined;
  let preserveBackup = false;

  try {
    // 1. Download/extract into a private temp tree.
    try {
      extractedDir = await downloadRole(registry, roleId, version, undefined, undefined, {
        progress,
        archivePath: input.archivePath,
      });
    } catch (error) {
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }

    // 2. Verify integrity before touching the installed tree.
    if (input.expectedIntegrity !== undefined) {
      progress?.phaseStart("verifying", asset);
    }
    let integrity: string;
    try {
      integrity = await computeIntegrity(extractedDir);
    } catch (err) {
      removeTreeBestEffort(extractedDir);
      extractedDir = undefined;
      const msg = `integrity check failed for role "${assetLabel}": ${escapeErrorForDisplay(err)}`;
      progress?.phaseFail("verifying", {
        asset,
        reason: msg,
        attempt: 1,
        maxAttempts: 1,
      });
      throw new Error(msg);
    }
    if (input.expectedIntegrity !== undefined && integrity !== input.expectedIntegrity) {
      removeTreeBestEffort(extractedDir);
      extractedDir = undefined;
      const msg = `integrity check failed for role "${assetLabel}": expected ${escapeForDisplay(input.expectedIntegrity)}, computed ${escapeForDisplay(integrity)}; refusing to ${refuseVerb}`;
      progress?.phaseFail("verifying", {
        asset,
        reason: msg,
        attempt: 1,
        maxAttempts: 1,
      });
      throw new Error(msg);
    }
    if (input.expectedIntegrity !== undefined) {
      progress?.phaseComplete("verifying");
    }

    // 3. Resolve the destination (path-safety validation happens here).
    try {
      targetDir = getRolePath(registryName, roleId, version);
    } catch (err) {
      removeTreeBestEffort(extractedDir);
      extractedDir = undefined;
      throw new Error(escapeErrorForDisplay(err), { cause: sanitizeErrorForDisplay(err) });
    }

    // 4. Stage into a sibling of the target. Before the swap, best-effort read
    // the currently installed role.yaml so a user-configured `model:` (written
    // through the sync symlink by `rolebox config`) survives the version swap.
    let previousModel: string | undefined;
    if (existing) {
      try {
        const oldPath = getRolePath(existing.registry, existing.role, existing.version);
        previousModel = readConfiguredModel(join(oldPath, "role.yaml"));
      } catch {
        previousModel = undefined;
      }
    }
    if (previousModel === undefined) {
      previousModel = readConfiguredModel(join(targetDir, "role.yaml"));
    }
    try {
      ensureWritableDir(dirname(targetDir));
    } catch (error) {
      removeTreeBestEffort(extractedDir);
      extractedDir = undefined;
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }
    const stagingPath = uniqueSiblingPath(targetDir, roleId, version, "staging");
    staging = stagingPath;
    progress?.phaseStart("installing", targetDir);
    const extracted = extractedDir;
    try {
      moveDir(extracted, stagingPath);
      extractedDir = undefined;
    } catch (err) {
      removeTreeBestEffort(extracted);
      extractedDir = undefined;
      removeTreeBestEffort(stagingPath);
      staging = undefined;
      const msg = placementError(input.operation, assetLabel, err);
      progress?.phaseFail("installing", { asset, reason: msg, attempt: 1, maxAttempts: 1 });
      throw new Error(msg);
    }

    // 5. Backup-style swap: move an existing target aside, then move staging in.
    const targetExists = lstatSync(targetDir, { throwIfNoEntry: false }) !== undefined;
    if (targetExists) {
      backup = uniqueSiblingPath(targetDir, roleId, version, "backup");
      try {
        moveDir(targetDir, backup);
      } catch (err) {
        backup = undefined;
        removeTreeBestEffort(stagingPath);
        staging = undefined;
        const msg = placementError(input.operation, assetLabel, err);
        progress?.phaseFail("installing", { asset, reason: msg, attempt: 1, maxAttempts: 1 });
        throw new Error(msg);
      }
    }

    try {
      moveDir(stagingPath, targetDir);
      staging = undefined;
    } catch (err) {
      // Remove any partial destination, restore the old copy when possible,
      // then report the failure.
      if (targetDir !== undefined) removeTreeBestEffort(targetDir);
      if (backup !== undefined) {
        try {
          moveDir(backup, targetDir);
          backup = undefined;
        } catch {
          // The backup remains on disk; the error below still reports failure.
          preserveBackup = true;
        }
      }
      removeTreeBestEffort(stagingPath);
      staging = undefined;
      const msg = placementError(input.operation, assetLabel, err);
      progress?.phaseFail("installing", { asset, reason: msg, attempt: 1, maxAttempts: 1 });
      throw new Error(msg);
    }

    // 6. Carry over a differing configured model and record the lock entry;
    // any failure before the lock lands rolls the new tree back, restoring the
    // previous version's role.yaml (including its configured model).
    let carriedOverModel: CarriedOverModel | undefined;
    let rollbackReason = "lock";
    try {
      if (previousModel !== undefined) {
        const newModel = readConfiguredModel(join(targetDir, "role.yaml"));
        if (newModel !== previousModel) {
          rollbackReason = "model";
          updateRoleModelFile(join(targetDir, "role.yaml"), previousModel);
          carriedOverModel = {
            model: previousModel,
            ...(newModel !== undefined ? { replacedModel: newModel } : {}),
          };
        }
      }
      rollbackReason = "lock";
      addToLock({
        role: roleId,
        registry: registryName,
        version,
        installedAt: new Date().toISOString(),
        integrity,
      });
    } catch (err) {
      if (targetDir !== undefined) {
        removeTreeBestEffort(targetDir);
      }
      if (backup !== undefined) {
        try {
          moveDir(backup, targetDir);
          backup = undefined;
        } catch {
          // Leave the backup path for recovery; the error still reports failure.
          preserveBackup = true;
        }
      }
      const msg = rollbackReason === "model"
        ? `failed to carry over the configured model for role "${assetLabel}": ${escapeErrorForDisplay(err)}`
        : `failed to update the lock file for role "${assetLabel}": ${escapeErrorForDisplay(err)}`;
      progress?.phaseFail("installing", { asset, reason: msg, attempt: 1, maxAttempts: 1 });
      throw new Error(msg);
    }
    progress?.phaseComplete("installing");

    // 7. Remove the old version directory (a different path) after success.
    let removedOldPath: string | undefined;
    let oldVersionRemovalFailed: string | undefined;
    if (existing) {
      const oldPath = getRolePath(existing.registry, existing.role, existing.version);
      if (oldPath !== targetDir && existsSync(oldPath)) {
        removeTreeBestEffort(oldPath);
        if (existsSync(oldPath)) oldVersionRemovalFailed = oldPath;
        else removedOldPath = oldPath;
      }
    }

    // 8. Drop the backup of a replaced same-version directory.
    if (backup !== undefined) {
      removeTreeBestEffort(backup);
      backup = undefined;
    }

    return {
      integrity,
      targetDir,
      removedOldPath,
      oldVersionRemovalFailed,
      ...(carriedOverModel !== undefined ? { carriedOverModel } : {}),
    };
  } finally {
    if (extractedDir !== undefined) removeTreeBestEffort(extractedDir);
    if (staging !== undefined) removeTreeBestEffort(staging);
    if (backup !== undefined && !preserveBackup) removeTreeBestEffort(backup);
  }
}

function placementError(
  operation: "install" | "update",
  assetLabel: string,
  err: unknown,
): string {
  const reason = escapeErrorForDisplay(err);
  if (operation === "install") {
    return `install failed for role "${assetLabel}" while placing the new version; the previously-installed version (if any) is left intact: ${reason}`;
  }
  return `failed to place the updated version for "${assetLabel}"; the previously-installed version is left intact: ${reason}`;
}
