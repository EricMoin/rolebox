/**
 * Effective-configuration inspection shared by `rolebox info` and
 * `rolebox doctor`.
 *
 * Loads one role directory through the runtime role loader, resolves its
 * skills/functions/references/subagents through the existing resolver stack,
 * runs the shared asset validation checks and explains model resolution for
 * the selected harness target. Every finding is returned as structured data so
 * both commands report the same diagnosis.
 *
 * @module
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadRoleAtDirectory } from "../loader/role-loader.ts";
import { resolveRoleDirectory } from "../resolver/orchestrator.ts";
import { initModelResolver, resolveModelDetail } from "../resolver/model-resolver.ts";
import { validateResolvedAssets } from "../asset/asset-validate.ts";
import { withRoleDiagnostics } from "../role-diagnostics.ts";
import type { RoleDiagnostic } from "../role-diagnostics.ts";
import type { ValidationIssue } from "../asset/issue-renderer.ts";
import { platformPathIds, resolvePlatformPathsStrict } from "../utils/platform-paths.ts";
import { resolvePackageRoot } from "../platform/adapters/shared/installation-files.ts";
import { escapeForDisplay } from "./display-safety.ts";
import { SyncTarget } from "../constants.ts";
import type { ResolvedRole, RoleConfig } from "../types.ts";

export interface InspectRoleInput {
  readonly roleId: string;
  readonly roleDir: string;
  /** Harness target whose catalog and global asset directories are used. */
  readonly target?: string;
}

export interface RoleInspectionResult {
  /** True when the loader produced a validated role config. */
  readonly loaded: boolean;
  readonly config: RoleConfig | null;
  readonly resolved: ResolvedRole | null;
  readonly issues: RoleDiagnostic[];
  /** True when the role loaded, resolved and produced no error-severity issue. */
  readonly passed: boolean;
}

function resolveTargetPaths(target: string) {
  const paths = resolvePlatformPathsStrict(target);
  if (paths === undefined) {
    throw new Error(
      `Unknown target: "${escapeForDisplay(target)}". Supported targets: ${platformPathIds().join(", ")}`,
    );
  }
  return paths;
}

/** Validate a harness target id for role inspection and return its canonical id. */
export function resolveInspectionTarget(target?: string): string {
  const resolved = target ?? SyncTarget.Opencode;
  resolveTargetPaths(resolved);
  return resolved;
}

function mapAssetIssue(issue: ValidationIssue): RoleDiagnostic {
  let code = `asset-${issue.type}`;
  if (issue.type === "function" && issue.issue.includes("requires nonexistent function")) {
    code = "function-requires-missing";
  } else if (issue.type === "function" && issue.issue.includes("unknown condition")) {
    code = "condition-unknown";
  } else if (issue.type === "reference" && issue.issue.includes("file not found")) {
    code = "reference-missing";
  } else if (issue.type === "reference") {
    code = "reference-unverified";
  }
  return {
    severity: issue.severity,
    code,
    message: issue.issue,
    asset: issue.asset,
  };
}

function checkModel(
  model: string,
  agentLabel: string,
  target: string,
  configDir: string,
  issues: RoleDiagnostic[],
): void {
  const detail = resolveModelDetail(model);
  if (detail.status === "empty" || detail.status === "known") return;
  if (detail.status === "alias" && detail.aliasTargetKnown === true) return;
  if (detail.status === "uninitialized") {
    issues.push({
      severity: "warning",
      code: "model-unresolved",
      message: `Model resolver was not initialized for ${agentLabel}; model "${model}" cannot be checked against the ${target} catalog.`,
    });
    return;
  }
  if (detail.status === "alias") {
    issues.push({
      severity: "warning",
      code: "model-alias-unknown",
      message: `${agentLabel} model alias "${model}" resolves to "${detail.resolved}", which is not in the ${target} model catalog.`,
    });
    return;
  }
  issues.push({
    severity: "warning",
    code: "model-unresolved",
    message: `${agentLabel} model "${model}" cannot be resolved against the ${target} model catalog or aliases in ${join(configDir, "role_config.yaml")}; the runtime passes it through unchanged.`,
  });
}

function checkSubagentModels(
  subagents: ResolvedRole["subagents"],
  parentModel: string | undefined,
  target: string,
  configDir: string,
  issues: RoleDiagnostic[],
): void {
  for (const sub of subagents) {
    const model = sub.config.model;
    if (typeof model === "string" && model !== parentModel) {
      checkModel(model, `Subagent "${sub.config.name}"`, target, configDir, issues);
    }
    checkSubagentModels(
      sub.subagents,
      model ?? parentModel,
      target,
      configDir,
      issues,
    );
  }
}

/** Inspect one role directory and return its effective configuration findings. */
export async function inspectRoleDirectory(
  input: InspectRoleInput,
): Promise<RoleInspectionResult> {
  const target = resolveInspectionTarget(input.target);
  const paths = resolveTargetPaths(target);
  const issues: RoleDiagnostic[] = [];

  if (!existsSync(input.roleDir)) {
    issues.push({
      severity: "error",
      code: "role-directory-missing",
      message: `Role directory not found: ${input.roleDir}`,
    });
    return { loaded: false, config: null, resolved: null, issues, passed: false };
  }

  initModelResolver(paths.configDir, target);
  const state: { config: RoleConfig | null; resolved: ResolvedRole | null } = {
    config: null,
    resolved: null,
  };

  await withRoleDiagnostics((diagnostic) => {
    issues.push(diagnostic);
  }, async () => {
    state.config = await loadRoleAtDirectory(input.roleDir, input.roleId);
    if (state.config === null) return;

    try {
      const ctx = {
        roleboxDir: input.roleDir,
        globalSkillsDir: paths.skillsDir,
        configDir: paths.configDir,
        builtinDir: join(resolvePackageRoot(import.meta.url), "functions"),
        roleFunctionsMap: new Map(),
      };
      state.resolved = await resolveRoleDirectory(
        input.roleId,
        input.roleDir,
        state.config,
        ctx,
      );
      const assetIssues = await validateResolvedAssets([state.resolved], {
        roleFilter: input.roleId,
      });
      for (const assetIssue of assetIssues) issues.push(mapAssetIssue(assetIssue));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      issues.push({
        severity: "error",
        code: "resolution-failed",
        message: `Failed to resolve role "${input.roleId}": ${reason}`,
      });
      state.resolved = null;
    }
  });
  const { config, resolved } = state;

  if (config === null && issues.length === 0) {
    issues.push({
      severity: "error",
      code: "role-load-failed",
      message: `Role "${input.roleId}" could not be loaded from ${input.roleDir}`,
    });
  }

  if (config !== null) {
    if (typeof config.model === "string") {
      checkModel(config.model, `Role "${config.name}"`, target, paths.configDir, issues);
    }
    checkSubagentModels(
      resolved?.subagents ?? [],
      config.model,
      target,
      paths.configDir,
      issues,
    );
  }

  const passed =
    config !== null &&
    resolved !== null &&
    !issues.some((issue) => issue.severity === "error");

  return { loaded: config !== null, config, resolved, issues, passed };
}
