import path from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";

import { resolveSkills } from "./skill-resolver.ts";
import { resolveAllReferences } from "./reference-resolver.ts";
import { resolveFunctions } from "../function/file-resolver.ts";
import { buildAgentPrompt, buildPrimaryRolePrompt } from "../prompt/builder.ts";
import { collectOpenRoles, type OpenRoleEntry } from "./open-roles.ts";
import { subagentDir, globalFunctionsPath, toPosixPath } from "../utils/paths.ts";
import { subagentIdSlug } from "../utils/subagent-id.ts";
import { createSubLogger, formatError } from "../logger.ts";
import type { RoleConfig, ResolvedRole, ResolvedSubAgent, ResolvedSkill, ResolvedFunction, ResolvedReference, SubAgentConfig } from "../types.ts";
import { ReferenceScope, DEFAULT_FUNCTIONS, SUBAGENT_ID_SEPARATOR, INHERITABLE_FIELDS } from "../constants.ts";
import { MAX_SUBAGENT_DEPTH, isValidAgentName, isValidRoleId } from "../loader/validation.ts";

const log = createSubLogger("orchestrator");

export interface ResolveContext {
  roleboxDir: string;
  globalSkillsDir: string;
  configDir: string;
  builtinDir: string;
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
}

interface ResolveAgentBundleInput {
  skillNames: string[];
  roleDir: string;
  globalSkillsDir: string;
  /** Role-local skill containment root; defaults to `roleDir`. */
  containmentRoot?: string;
  enabledFunctionNames: string[];
  globalFunctionsDir: string;
  builtinDir: string;
  referenceConfig?: RoleConfig["references"];
  baseReferences?: ResolvedReference[];
  /** False when the agent shares its parent's directory and inherits its references. */
  discoverRoleReferences?: boolean;
}

interface ResolveAgentBundleOutput {
  skills: ResolvedSkill[];
  functions: ResolvedFunction[];
  roleReferences: ResolvedReference[];
  references: ResolvedReference[];
}

/** Deduplicate references by normalized file path, keeping the first (highest-priority) entry. */
function dedupeReferences(references: ResolvedReference[]): ResolvedReference[] {
  const seen = new Set<string>();
  const unique: ResolvedReference[] = [];
  for (const reference of references) {
    const key = toPosixPath(reference.filePath);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(reference);
  }
  return unique;
}

/**
 * Resolve an existing subagent directory and verify its real path stays inside
 * the parent role directory (a symlink must not redirect resolution outside).
 */
function containedSubagentDir(roleDir: string, slug: string): string | null {
  const candidate = subagentDir(roleDir, slug);
  if (!existsSync(candidate)) return null;
  try {
    const rootReal = realpathSync(path.resolve(roleDir));
    const candidateReal = realpathSync(candidate);
    if (!statSync(candidateReal).isDirectory()) return null;
    const rel = path.relative(rootReal, candidateReal);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

async function resolveAgentBundle(
  input: ResolveAgentBundleInput,
): Promise<ResolveAgentBundleOutput> {
  const {
    skillNames,
    roleDir,
    globalSkillsDir,
    containmentRoot,
    enabledFunctionNames,
    globalFunctionsDir,
    builtinDir,
    referenceConfig,
    baseReferences,
    discoverRoleReferences = true,
  } = input;

  const skills = skillNames.length > 0
    ? await resolveSkills(skillNames, roleDir, globalSkillsDir, containmentRoot ?? roleDir)
    : [];

  const functions = enabledFunctionNames.length > 0
    ? await resolveFunctions(enabledFunctionNames, roleDir, globalFunctionsDir, builtinDir)
    : [];

  const ownRoleRefs = discoverRoleReferences
    ? await resolveAllReferences(roleDir, ReferenceScope.Role, referenceConfig)
    : [];
  const skillRefs = skills.flatMap((s) => s.references);
  const references = dedupeReferences([
    ...(baseReferences ?? []),
    ...ownRoleRefs,
    ...skillRefs,
  ]);

  return { skills, functions, roleReferences: ownRoleRefs, references };
}

async function resolveSubagents(
  parentFullId: string,
  configs: SubAgentConfig[],
  depth: number,
  roleId: string,
  roleDir: string,
  containmentRoot: string,
  ctx: ResolveContext,
  roleReferences: ResolvedReference[],
  inheritedParent: RoleConfig | SubAgentConfig,
  functionsOut: Map<string, ResolvedFunction[]>,
  ancestors: readonly unknown[] = [],
): Promise<ResolvedSubAgent[]> {
  if (depth >= MAX_SUBAGENT_DEPTH) {
    log.warn("Skipping subagents beyond max depth", {
      parentId: parentFullId,
      maxDepth: MAX_SUBAGENT_DEPTH,
    });
    return [];
  }

  const globalFunctionsDir = globalFunctionsPath(ctx.configDir);

  const uniqueConfigs = new Map<string, SubAgentConfig>();
  for (const config of configs) {
    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      log.warn("Skipping malformed subagent definition", { parentId: parentFullId });
      continue;
    }
    if (!isValidAgentName(config.name)) {
      log.warn(`Skipping subagent with invalid name "${String((config as { name?: unknown }).name)}"`, {
        parentId: parentFullId,
      });
      continue;
    }
    if (ancestors.includes(config)) {
      log.warn("Skipping circular nested subagent definition", {
        parentId: parentFullId,
        name: config.name,
      });
      continue;
    }
    uniqueConfigs.set(subagentIdSlug(config.name), config);
  }

  const settled = await Promise.allSettled(
    [...uniqueConfigs.values()].map(async (saConfig) => {
      const childSlug = subagentIdSlug(saConfig.name);
      const childId = `${parentFullId}${SUBAGENT_ID_SEPARATOR}${childSlug}`;

      const slugDir = containedSubagentDir(roleDir, childSlug);
      const nameDir = containedSubagentDir(roleDir, saConfig.name);
      const hasOwnDir = slugDir !== null || nameDir !== null;
      const saRoleDir = slugDir ?? nameDir ?? roleDir;
      const saLocalSkills = saConfig.skills ?? [];
      const saGlobalSkills = saConfig.opencode_skills ?? [];
      const saAllSkillNames = [...saLocalSkills, ...saGlobalSkills];
      const saFunctionNames = [...new Set([...DEFAULT_FUNCTIONS, ...(saConfig.functions ?? [])])];
      const saEnabledFunctions = saFunctionNames.filter(
        (fn) => !(saConfig.disable_functions ?? []).includes(fn),
      );

      const saBundle = await resolveAgentBundle({
        skillNames: saAllSkillNames,
        roleDir: saRoleDir,
        globalSkillsDir: ctx.globalSkillsDir,
        containmentRoot,
        enabledFunctionNames: saEnabledFunctions,
        globalFunctionsDir,
        builtinDir: ctx.builtinDir,
        baseReferences: roleReferences,
        discoverRoleReferences: hasOwnDir,
      });
      const { skills: saSkills, functions: saFunctions, references: saReferences } = saBundle;

      // Resolve nested subagents first so we can include their metadata
      // in this subagent's prompt `## Available sub-agents` block.
      const resolvedChildren = saConfig.subagents?.length
        ? await resolveSubagents(
            childId,
            saConfig.subagents,
             depth + 1,
             roleId,
             saRoleDir,
             containmentRoot,
             ctx,
            saReferences,
            saConfig,
            functionsOut,
            [...ancestors, saConfig],
          )
        : [];

      const childMetadata = resolvedChildren.map(child => ({
        id: child.id,
        name: child.config.name,
        description: child.config.description,
      }));

      const saPrompt = buildAgentPrompt(saConfig, saSkills, {
        references: saReferences,
        canDelegate: saConfig.tools?.graph_declare !== false,
        ...(childMetadata.length > 0 ? { subagents: childMetadata } : {}),
      });

      functionsOut.set(childId, saFunctions);

      const inheritedFrom: Record<string, unknown> = {};
      for (const key of INHERITABLE_FIELDS) {
        const parentVal = inheritedParent[key];
        if (parentVal !== undefined && saConfig[key] === parentVal) {
          inheritedFrom[key] = parentVal;
        }
      }

      return {
        id: childId,
        config: saConfig,
        prompt: saPrompt,
        skills: saSkills,
        functions: saFunctions,
        references: saReferences,
        parentId: parentFullId,
        inheritedFrom,
        subagents: resolvedChildren,
      };
    }),
  );

  const failed = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed !== undefined) throw failed.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<ResolvedSubAgent>).value);
}

/** Resolve top-level teammates, excluding the requesting role when known. */
export function resolvePublicAgents(
  _config: RoleConfig,
  openRegistry: Map<string, OpenRoleEntry>,
  roleId?: string,
): Array<{ id: string; name: string; description: string }> {
  return [...openRegistry.values()]
    .filter((entry) => entry.roleId !== roleId && !entry.roleId.includes(SUBAGENT_ID_SEPARATOR))
    .map((entry) => ({ id: entry.roleId, name: entry.name, description: entry.description }));
}

interface BuiltRoleBundle {
  role: ResolvedRole;
  functions: ResolvedFunction[];
  localFunctions: Map<string, ResolvedFunction[]>;
}

async function buildRoleBase(
  roleId: string,
  roleDir: string,
  config: RoleConfig,
  ctx: ResolveContext,
): Promise<BuiltRoleBundle> {
  const localSkills = config.skills ?? [];
  const globalSkills = config.opencode_skills ?? [];
  const allSkillNames = [...localSkills, ...globalSkills];

  const functionNames = [...new Set([...DEFAULT_FUNCTIONS, ...(config.functions ?? [])])];
  const enabledFunctions = functionNames.filter(
    (fn) => !(config.disable_functions ?? []).includes(fn),
  );

  const globalFunctionsDir = globalFunctionsPath(ctx.configDir);

  const bundle = await resolveAgentBundle({
    skillNames: allSkillNames,
    roleDir,
    globalSkillsDir: ctx.globalSkillsDir,
    enabledFunctionNames: enabledFunctions,
    globalFunctionsDir,
    builtinDir: ctx.builtinDir,
    referenceConfig: config.references,
  });
  const { skills, functions, roleReferences, references: allReferences } = bundle;

  // Child functions stay in a role-local map until the whole role
  // (including its prompt) resolves successfully, so a failed role cannot
  // leak partial entries into the shared roleFunctionsMap.
  const localFunctions = new Map<string, ResolvedFunction[]>();
  const resolvedSubagents = config.subagents?.length
    ? await resolveSubagents(
        roleId,
        config.subagents,
        0,
        roleId,
        roleDir,
        roleDir,
        ctx,
        roleReferences,
        config,
        localFunctions,
        [config],
      )
    : [];

  return {
    role: {
      id: roleId,
      directory: roleDir,
      config,
      prompt: config.prompt,
      skills,
      functions,
      references: allReferences,
      subagents: resolvedSubagents,
      ...(config.dispatch ? { dispatchConfig: config.dispatch as ResolvedRole["dispatchConfig"] } : {}),
      ...(Array.isArray(config.auto_activate)
        ? { auto_activate: config.auto_activate }
        : {}),
      ...(typeof config.locked === "boolean"
        ? { locked: config.locked }
        : {}),
    },
    functions,
    localFunctions,
  };
}

/**
 * Resolve one role at an explicit directory (used by CLI diagnostics where an
 * installed role lives under `roles/<registry>/<role>@<version>` rather than
 * under a harness rolebox directory).
 */
export async function resolveRoleDirectory(
  roleId: string,
  roleDir: string,
  config: RoleConfig,
  ctx: ResolveContext,
): Promise<ResolvedRole> {
  if (!isValidRoleId(roleId)) {
    throw new Error(`Invalid role ID "${roleId}"`);
  }
  const bundle = await buildRoleBase(roleId, roleDir, config, ctx);
  bundle.role.prompt = buildPrimaryRolePrompt(bundle.role, { publicAgents: [] });
  for (const [id, functions] of bundle.localFunctions) {
    ctx.roleFunctionsMap.set(id, functions);
  }
  ctx.roleFunctionsMap.set(bundle.role.id, bundle.functions);
  return bundle.role;
}

export async function resolveAllRoles(
  roles: Map<string, RoleConfig>,
  ctx: ResolveContext,
): Promise<ResolvedRole[]> {
  interface PendingRole {
    role: ResolvedRole;
    functions: ResolvedFunction[];
    localFunctions: Map<string, ResolvedFunction[]>;
  }
  const pending: PendingRole[] = [];

  for (const [roleId, config] of roles) {
    if (!isValidRoleId(roleId)) {
      log.error("Skipping role with invalid ID", { roleId });
      continue;
    }
    try {
      // The role directory may be a symlink or junction to the shared role
      // source created by `rolebox sync`; roleId is already validated as a
      // single safe component, and per-directory bounds guard nested files.
      const roleDir = path.join(ctx.roleboxDir, roleId);
      const bundle = await buildRoleBase(roleId, roleDir, config, ctx);
      pending.push(bundle);
    } catch (err) {
      log.error("Failed to process role, skipping", { roleId, error: formatError(err) });
    }
  }

  const openRegistry = collectOpenRoles(pending.map((item) => item.role));
  const resolved: ResolvedRole[] = [];
  for (const item of pending) {
    try {
      item.role.prompt = buildPrimaryRolePrompt(item.role, {
        publicAgents: resolvePublicAgents(item.role.config, openRegistry, item.role.id),
      });
      resolved.push(item.role);
      for (const [id, functions] of item.localFunctions) {
        ctx.roleFunctionsMap.set(id, functions);
      }
      ctx.roleFunctionsMap.set(item.role.id, item.functions);
    } catch (err) {
      log.error("Failed to build role prompt, skipping", {
        roleId: item.role.id,
        error: formatError(err),
      });
    }
  }

  return resolved;
}
