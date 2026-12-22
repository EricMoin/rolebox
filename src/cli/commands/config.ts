import { defineCommand } from "citty";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { findLocalInLock, loadLock } from "../config.ts";
import { findDiscoveredLocalRoles } from "../local-roles.ts";
import { assertSafePathSegment, getSyncTarget } from "../paths.ts";
import { samePath } from "../../utils/paths.ts";
import { SyncTarget } from "../../constants.ts";
import { PLATFORM_REGISTRY } from "../../platform/registry.ts";
import { scanModelsForTarget } from "../../platform/model-catalog/index.ts";
import { scanRoleModels, updateRoleModelFiles, validateModelId } from "../role-models.ts";
import { escapeForDisplay } from "../display-safety.ts";
import { pickSyncedRole, pickTarget } from "../pick.ts";
import { reportFailureLine } from "../support/errors.ts";
import { writeStdoutLine } from "../support/output.ts";
import {
  assertInteractiveContext,
  fullPrompts,
  realPrompts,
  requireInteractive,
  type ConfigPrompts,
  type PromptApi,
} from "../support/prompt.ts";
import type { ModelOption } from "../../platform/model-catalog/index.ts";
import type { RoleModelEntry } from "../role-models.ts";

export type { ConfigPrompts } from "../support/prompt.ts";

// ── Constants ─────────────────────────────────────────────────────

const KEEP_CURRENT = "__keep__";
const CUSTOM = "__custom__";
const CONFIGURE_INDIVIDUALLY = "__individual__";
const APPLY_ALL = "__apply_all__";
const SYNC_TARGET_IDS = PLATFORM_REGISTRY.map((platform) => platform.id);

// ── Helpers ───────────────────────────────────────────────────────

function modelLabel(m: ModelOption): string {
  // A structurally-extracted model may carry no provider (see the dsh reader),
  // so never render a dangling `Name ()`.
  return m.provider.length > 0 ? `${m.name} (${m.provider})` : m.name;
}

interface ModelSelectOption {
  value: string;
  label: string;
  hint?: string;
}

/**
 * Build select options from available models, adding "Keep current" and
 * "Custom" options where appropriate. Display text is escaped; values stay raw.
 */
function buildModelOptions(
  available: ModelOption[],
  currentModel: string,
  includeKeep = currentModel.trim().length > 0,
): ModelSelectOption[] {
  const options: ModelSelectOption[] = [];

  if (includeKeep && currentModel.trim().length > 0) {
    options.push({
      value: KEEP_CURRENT,
      label: "Keep current",
      hint: escapeForDisplay(currentModel),
    });
  }

  for (const m of available) {
    options.push({ value: m.id, label: escapeForDisplay(modelLabel(m)) });
  }

  options.push({
    value: CUSTOM,
    label: "Custom (enter manually)",
    hint: "Type any model identifier",
  });

  return options;
}

export type ModelChoice =
  | { kind: "cancel" }
  | { kind: "keep" }
  | { kind: "set"; model: string };

/**
 * Single select/KEEP/CUSTOM/validate flow shared by primary, apply-all and
 * per-subagent configuration.
 */
async function promptForModel(opts: {
  message: string;
  customMessage?: string;
  available: ModelOption[];
  currentModel: string;
  prompts: ConfigPrompts;
  includeKeep: boolean;
}): Promise<ModelChoice> {
  const chosen = await opts.prompts.select({
    message: escapeForDisplay(opts.message),
    options: buildModelOptions(opts.available, opts.currentModel, opts.includeKeep),
  });
  if (opts.prompts.isCancel(chosen)) return { kind: "cancel" };
  if (chosen === KEEP_CURRENT) return { kind: "keep" };

  let model: string;
  if (chosen === CUSTOM) {
    const custom = await opts.prompts.text({
      message: escapeForDisplay(opts.customMessage ?? "Enter custom model identifier:"),
      placeholder: "e.g. provider/model-name",
      validate(value = "") {
        const result = validateModelId(value);
        return result.ok ? undefined : result.error;
      },
    });
    if (opts.prompts.isCancel(custom)) return { kind: "cancel" };
    model = typeof custom === "string" ? custom : String(custom);
  } else {
    model = typeof chosen === "string" ? chosen : String(chosen);
  }

  const validation = validateModelId(model);
  if (!validation.ok) {
    throw new Error(`Invalid model identifier '${escapeForDisplay(model)}': ${escapeForDisplay(validation.error)}`);
  }
  return { kind: "set", model: validation.value };
}

/**
 * Split a role's scanned `role.yaml` entries into its primary (the root
 * `{roleDir}/role.yaml`) and its subagents (every other entry).
 *
 * Matching is separator-insensitive via {@link samePath}: fast-glob returns
 * forward-slash absolute paths while `join` builds native-separator paths, so a
 * strict `===` comparison could misclassify the primary as a subagent on win32.
 * When no entry matches the root, `primary` is undefined and every entry is
 * returned as a subagent.
 */
export function partitionRoleEntries(
  entries: RoleModelEntry[],
  roleDir: string,
): { primary?: RoleModelEntry; subagents: RoleModelEntry[] } {
  const primary = entries.find((e) => samePath(e.path, join(roleDir, "role.yaml")));
  const subagents = entries.filter((e) => e !== primary);
  return { primary, subagents };
}

/*
 * ConfigPrompts is re-exported from the shared prompt layer above; tests
 * inject a scripted fake through the same seam as configInteractive.
 */

interface ModelUpdate {
  name: string;
  path: string;
  oldModel: string;
  newModel: string;
}

function displayPath(path: string, projectDir: string): string {
  const rel = relative(projectDir, path);
  return escapeForDisplay(rel === "" ? "." : rel);
}

// ── Interactive Flow ──────────────────────────────────────────────

/**
 * Interactive model configuration for one role.
 *
 * `projectDir` selects the directory whose project-level documents contribute
 * models and whose relative paths are displayed; it is a parameter (not an
 * ambient `process.cwd()` read) so tests do not need `process.chdir()`.
 */
export async function runInteractive(
  roleDir: string,
  target: string,
  prompts: ConfigPrompts = fullPrompts,
  projectDir: string = process.cwd(),
): Promise<void> {
  const available = scanModelsForTarget(target, { projectDir });
  const allEntries = scanRoleModels(roleDir);

  if (allEntries.length === 0) {
    prompts.log.error(
      `No role.yaml files found in ${displayPath(roleDir, projectDir)}`,
    );
    return;
  }

  const { primary, subagents } = partitionRoleEntries(allEntries, roleDir);
  const updated: ModelUpdate[] = [];

  prompts.intro("rolebox config");

  const record = (entry: RoleModelEntry, newModel: string): void => {
    if (newModel !== entry.model) {
      updated.push({
        name: entry.name,
        path: entry.path,
        oldModel: entry.model,
        newModel,
      });
    }
  };

  // ── 1. Configure primary role ──────────────────────────────────────
  if (primary) {
    const choice = await promptForModel({
      message: `Select model for ${primary.name}:`,
      available,
      currentModel: primary.model,
      prompts,
      includeKeep: primary.model.trim().length > 0,
    });
    if (choice.kind === "cancel") {
      prompts.cancel("Operation cancelled.");
      return;
    }
    if (choice.kind === "set") record(primary, choice.model);
  }

  // ── 2. Configure subagents ────────────────────────────────────────
  if (subagents.length > 0) {
    const mode = await prompts.select({
      message: escapeForDisplay("Configure subagents individually or apply one model to all?"),
      options: [
        {
          value: APPLY_ALL,
          label: "Apply one model to all subagents",
          hint: `${subagents.length} subagent(s)`,
        },
        {
          value: CONFIGURE_INDIVIDUALLY,
          label: "Configure each subagent separately",
        },
      ],
    });

    if (prompts.isCancel(mode)) {
      prompts.cancel("Operation cancelled.");
      return;
    }

    if (mode === APPLY_ALL) {
      const models = new Set(subagents.map((s) => s.model));
      const sharedModel = models.size === 1 ? subagents[0]!.model : "";
      const includeKeep = sharedModel.trim().length > 0;
      const choice = await promptForModel({
        message: `Select model for all ${subagents.length} subagent(s):`,
        customMessage: "Enter custom model identifier for all subagents:",
        available,
        currentModel: sharedModel,
        prompts,
        includeKeep,
      });
      if (choice.kind === "cancel") {
        prompts.cancel("Operation cancelled.");
        return;
      }
      if (choice.kind === "set") {
        for (const sub of subagents) record(sub, choice.model);
      }
    } else {
      for (const sub of subagents) {
        const choice = await promptForModel({
          message: `Select model for subagent "${sub.name}":`,
          customMessage: `Enter custom model identifier for "${sub.name}":`,
          available,
          currentModel: sub.model,
          prompts,
          includeKeep: sub.model.trim().length > 0,
        });
        if (choice.kind === "cancel") {
          prompts.cancel("Operation cancelled.");
          return;
        }
        if (choice.kind === "set") record(sub, choice.model);
      }
    }
  }

  // ── 3. Apply atomically and summarize ─────────────────────────────
  if (updated.length === 0) {
    prompts.outro("No changes made.");
    return;
  }

  updateRoleModelFiles(updated.map((u) => ({ path: u.path, model: u.newModel })));

  prompts.log.success(`Updated ${updated.length} role.yaml file(s):`);
  for (const u of updated) {
    prompts.log.message(
      `  ${escapeForDisplay(u.name)} (${displayPath(u.path, projectDir)}): ${escapeForDisplay(u.oldModel || "(none)")} → ${escapeForDisplay(u.newModel)}`,
    );
  }
  prompts.log.step(`Files: ${updated.length}`);
}

/**
 * Interactive flow for `rolebox config` without a role: pick a synced role
 * and return its name, or undefined when the user cancels. `prompts` is
 * injectable for tests.
 */
export async function configInteractive(
  prompts: PromptApi = realPrompts,
  hint: string = "Pass the role explicitly, e.g. `rolebox config <role>`.",
  target: string = SyncTarget.Opencode,
): Promise<string | undefined> {
  assertInteractiveContext("config", hint);
  const picked = await pickSyncedRole(target, "Select a role to configure:", prompts);
  return picked ?? undefined;
}

/**
 * Resolve which sync target `rolebox config` should operate on.
 */
export async function resolveConfigTarget(opts: {
  explicitTarget?: string;
  role?: string;
  interactive: boolean;
  prompts?: PromptApi;
}): Promise<string | undefined> {
  const { explicitTarget, role, interactive, prompts = realPrompts } = opts;
  // Reject traversal/invalid role segments before any target path is computed.
  if (role !== undefined) assertSafePathSegment(role, "role");

  if (explicitTarget) return explicitTarget;
  if (!interactive) return SyncTarget.Opencode;

  assertInteractiveContext(
    "config",
    "Pass --target explicitly, or use --model for non-interactive mode.",
  );
  const picked = await pickTarget(role, "Select a sync target:", prompts);
  return picked ?? undefined;
}

// ── Non-Interactive Flow ──────────────────────────────────────────

export async function runNonInteractive(
  roleDir: string,
  model: string,
  primaryOnly: boolean,
  projectDir: string = process.cwd(),
): Promise<void> {
  const validation = validateModelId(model);
  if (!validation.ok) {
    throw new Error(`Invalid model identifier '${escapeForDisplay(model)}': ${escapeForDisplay(validation.error)}`);
  }
  const normalizedModel = validation.value;
  const allEntries = scanRoleModels(roleDir);

  if (allEntries.length === 0) {
    reportFailureLine(`No role.yaml files found in ${escapeForDisplay(roleDir)}.`, { prefix: false });
    return;
  }

  let targets: RoleModelEntry[];

  if (primaryOnly) {
    const { primary } = partitionRoleEntries(allEntries, roleDir);
    if (!primary) {
      reportFailureLine(`No primary role.yaml found at ${escapeForDisplay(join(roleDir, "role.yaml"))}.`, { prefix: false });
      return;
    }
    targets = [primary];
  } else {
    targets = allEntries;
  }

  const updates = targets
    .filter((entry) => entry.model !== normalizedModel)
    .map((entry) => ({ entry, path: entry.path, model: normalizedModel }));

  if (updates.length === 0) {
    writeStdoutLine(`All role.yaml files already using model "${escapeForDisplay(normalizedModel)}".`);
    return;
  }

  updateRoleModelFiles(updates.map((u) => ({ path: u.path, model: u.model })));

  writeStdoutLine(`Updated ${updates.length} role.yaml file(s) to model "${escapeForDisplay(normalizedModel)}":`);
  for (const { entry } of updates) {
    writeStdoutLine(
      `  ${escapeForDisplay(entry.name)} (${displayPath(entry.path, projectDir)}): ${escapeForDisplay(entry.model || "(none)")} → ${escapeForDisplay(normalizedModel)}`,
    );
  }
}

// ── Command Definition ────────────────────────────────────────────

export default defineCommand({
  meta: {
    name: "config",
    description: "Configure models for a role and its subagents",
  },
  args: {
    role: {
      type: "positional",
      description:
        "Role name to configure (synced target role, registered local role, or workspace/target-located unmanaged role). Omit for interactive selection",
      required: false,
    },
    model: {
      type: "string",
      description: "Model ID to apply (non-interactive mode)",
      alias: "m",
    },
    "primary-only": {
      type: "boolean",
      description: "Only update the top-level role.yaml",
      alias: "p",
    },
    target: {
      type: "string",
      description: `Sync target: ${SYNC_TARGET_IDS.join(", ")} (default: ${SyncTarget.Opencode})`,
      alias: "t",
    },
  },
  async run({ args }) {
    let role: string | undefined = args.role;
    if (role !== undefined) assertSafePathSegment(role, "role");

    const target = await resolveConfigTarget({
      explicitTarget: args.target,
      role,
      interactive: !args.model,
      prompts: fullPrompts,
    });
    if (!target) return;

    if (!role) {
      const hint = args.model
        ? `Pass the role explicitly, e.g. \`rolebox config <role> --model ${args.model}\`.`
        : "Pass the role explicitly, e.g. `rolebox config <role>`.";
      role = await configInteractive(fullPrompts, hint, target);
      if (!role) return;
    }
    assertSafePathSegment(role, "role");

    const syncTarget = getSyncTarget(target);
    let roleDir = join(syncTarget, role);

    if (!existsSync(roleDir)) {
      // A registered local role (or a workspace-active unmanaged local role)
      // is configurable from its authored source without a sync link.
      const localEntry = findLocalInLock(role);
      if (localEntry && existsSync(localEntry.sourcePath)) {
        roleDir = localEntry.sourcePath;
      } else {
        const lock = loadLock();
        const workspaceLocal = findDiscoveredLocalRoles(role, { lock }).filter(
          (candidate) => candidate.locationKind === "workspace",
        );
        if (workspaceLocal.length === 1) {
          roleDir = workspaceLocal[0]!.sourcePath;
        }
      }
    }

    if (!existsSync(roleDir)) {
      const syncedElsewhere: SyncTarget[] = [];
      for (const candidate of SYNC_TARGET_IDS) {
        if (candidate === target) continue;
        try {
          if (existsSync(join(getSyncTarget(candidate), role))) {
            syncedElsewhere.push(candidate);
          }
        } catch {
          // Best-effort — a broken target path must not mask the not-found error.
        }
      }

      const base = `Role '${escapeForDisplay(role)}' not found in target '${escapeForDisplay(target)}' at ${escapeForDisplay(syncTarget)}.`;
      const hint =
        syncedElsewhere.length > 0
          ? ` It is synced to: ${syncedElsewhere.join(", ")}. Retry with \`rolebox config ${escapeForDisplay(role)} --target ${syncedElsewhere[0]}\`.`
          : " Run `rolebox sync` first.";
      reportFailureLine(base + hint, { prefix: false });
      return;
    }

    if (args.model) {
      await runNonInteractive(roleDir, args.model, args["primary-only"] ?? false, process.cwd());
    } else {
      requireInteractive("Interactive prompts require a TTY. Use --model for non-interactive mode.");
      await runInteractive(roleDir, target, undefined, process.cwd());
    }
  },
});
