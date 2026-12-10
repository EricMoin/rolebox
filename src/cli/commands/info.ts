import { defineCommand } from "citty";
import * as clack from "@clack/prompts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadLock, findInLock, findAllInLock } from "../config.ts";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../role-spec.ts";
import type { LockEntry } from "../types.ts";
import { getSyncTarget, getRolePath, getTargetConfigDir } from "../paths.ts";
import { computeIntegrity } from "../registry-client.ts";
import {
  escapeErrorForDisplay,
  escapeForDisplay,
  sanitizeErrorForDisplay,
  stringifyJsonForDisplay,
} from "../display-safety.ts";
import { assertInteractiveContext, pickInstalledRole } from "../pick.ts";
import type { PromptApi } from "../pick.ts";
import { DEFAULT_FUNCTIONS, RoleMode, ROLE_YAML } from "../../constants.ts";
import { PLATFORM_REGISTRY } from "../../platform/registry.ts";
import {
  bold,
  dim,
  green,
  yellow,
  red,
  cyan,
  SYM_OK,
  SYM_FAIL,
  SYM_WARN,
  SYM_ARROW,
  printHeader,
  printField,
  checkSymlink,
  listSymlinks,
  shortenPath,
} from "../format.ts";

interface RoleYaml {
  name?: string;
  description?: string;
  model?: string;
  mode?: string;
  temperature?: number;
  top_p?: number;
  variant?: string;
  skills?: string[];
  opencode_skills?: string[];
  functions?: string[];
  disable_functions?: string[];
  subagents?: Array<{ name?: string; description?: string }>;
  prompt?: string;
  prompt_file?: string;
}

interface InfoJson {
  role: string;
  name?: string;
  description?: string;
  version: string;
  registry: string;
  installedAt: string;
  integrity: string;
  path: string;
  model?: string;
  mode?: string;
  temperature?: number;
  skills: string[];
  functions: string[];
  subagents: Array<{ name: string; description?: string }>;
  /**
   * @deprecated Retained for backward compatibility; populated only when an
   * opencode target is registered.
   */
  sync: { synced: boolean; symlinkValid: boolean };
  syncTargets: Array<{ target: string; label: string; present: boolean; synced: boolean; symlinkValid: boolean; linkPath: string }>;
  integrityCheck?: { passed: boolean; expected: string; actual: string };
}

export async function info(spec: string, jsonOutput: boolean, checkIntegrity: boolean): Promise<void> {
  const parsed = parseRoleSpec(spec);
  const roleId = parsed.roleId;
  const roleLabel = displayRoleSpecPart(spec, roleId);

  // A `registry:role` spec selects that source's copy; a bare role selects the
  // only installed copy and refuses to guess when several sources provide one.
  const entries = parsed.registry
    ? [findInLock(roleId, parsed.registry)].filter((e): e is LockEntry => e !== undefined)
    : findAllInLock(roleId);

  if (entries.length === 0) {
    throw new Error(`Role "${roleLabel}" is not installed. Run \`rolebox list\` to see installed roles.`);
  }

  if (entries.length > 1) {
    throw new Error(
      `Role '${roleLabel}' is installed from more than one source: ${entries.map((e) => escapeForDisplay(e.registry)).join(", ")} — specify one, e.g. 'rolebox info ${escapeForDisplay(formatRoleSpec({ registry: entries[0]!.registry, roleId }))}'`,
    );
  }

  const entry = entries[0];

  let rolePath: string;
  let rolePathUnavailable = false;
  try {
    rolePath = getRolePath(entry.registry, entry.role, entry.version);
  } catch (err) {
    // A damaged lock can carry an unusable path segment; still show its
    // metadata (escaped) instead of failing the whole command.
    rolePath = "(invalid role path)";
    rolePathUnavailable = true;
    console.warn(
      `Warning: cannot resolve the installed path for ${escapeForDisplay(entry.registry)}:${escapeForDisplay(entry.role)}@${escapeForDisplay(entry.version)}: ${escapeErrorForDisplay(err)}`,
    );
  }
  const roleYamlPath = join(rolePath, ROLE_YAML);

  let roleConfig: RoleYaml = {};
  if (!rolePathUnavailable && existsSync(roleYamlPath)) {
    try {
      roleConfig = yaml.load(readFileSync(roleYamlPath, "utf-8")) as RoleYaml || {};
    } catch (err) {
      console.warn("Warning: Failed to load role YAML:", escapeForDisplay(roleYamlPath), escapeErrorForDisplay(err));
      roleConfig = {};
    }
  }

  // Compute sync status for EVERY registered platform — registry-driven, so a
  // new harness is reported here automatically.
  const syncTargets = PLATFORM_REGISTRY.map((platform) => {
    const linkPath = join(getSyncTarget(platform.id), entry.role);
    const sym = checkSymlink(linkPath, entry.role);
    const tSynced = sym.exists && sym.isSymlink;
    return {
      target: platform.id,
      label: platform.label,
      present: existsSync(getTargetConfigDir(platform.id)),
      synced: tSynced,
      symlinkValid: tSynced && sym.targetExists,
      linkPath,
    };
  });
  // opencode remains the backward-compatible top-level `sync` field. When no
  // opencode target is registered it is reported as unsynced — never borrowed
  // from another target's state.
  const opencodeSync = syncTargets.find((t) => t.target === "opencode");
  const synced = opencodeSync?.synced ?? false;
  const symlinkValid = opencodeSync?.symlinkValid ?? false;

  const allSkills = [...(roleConfig.skills || []), ...(roleConfig.opencode_skills || [])];
  const allFunctions = roleConfig.functions || [...DEFAULT_FUNCTIONS];
  const subagents = [
    ...(roleConfig.subagents || []).map((s) => ({ name: s.name || "unnamed", description: s.description })),
    ...(rolePathUnavailable ? [] : discoverFileSubagents(rolePath)),
  ];

  let integrityResult: { passed: boolean; expected: string; actual: string } | undefined;
  if (checkIntegrity && !rolePathUnavailable && existsSync(rolePath)) {
    let actual: string;
    try {
      actual = await computeIntegrity(rolePath);
    } catch (error) {
      throw new Error(escapeErrorForDisplay(error), { cause: sanitizeErrorForDisplay(error) });
    }
    integrityResult = {
      passed: actual === entry.integrity,
      expected: entry.integrity,
      actual,
    };
  }

  if (jsonOutput) {
    const output: InfoJson = {
      role: entry.role,
      name: roleConfig.name,
      description: roleConfig.description,
      version: entry.version,
      registry: entry.registry,
      installedAt: entry.installedAt,
      integrity: entry.integrity,
      path: rolePath,
      model: roleConfig.model,
      mode: roleConfig.mode,
      temperature: roleConfig.temperature,
      skills: allSkills,
      functions: allFunctions,
      subagents,
      sync: { synced, symlinkValid },
      syncTargets: syncTargets.map((t) => ({
        target: t.target,
        label: t.label,
        present: t.present,
        synced: t.synced,
        symlinkValid: t.symlinkValid,
        linkPath: t.linkPath,
      })),
      ...(integrityResult ? { integrityCheck: integrityResult } : {}),
    };
    console.log(stringifyJsonForDisplay(output));
    return;
  }

  // Role header
  console.log("");
  console.log(`${bold(escapeForDisplay(entry.role))}`);

  // Basic info
  printHeader("Details");
  if (roleConfig.name) printField("Name", escapeForDisplay(roleConfig.name));
  if (roleConfig.description) printField("Description", escapeForDisplay(roleConfig.description));
  printField("Version", escapeForDisplay(entry.version));
  printField("Registry", escapeForDisplay(entry.registry));
  printField("Installed", escapeForDisplay(entry.installedAt));
  printField("Integrity", dim(escapeForDisplay(entry.integrity)));
  printField("Path", escapeForDisplay(shortenPath(rolePath)));

  // Model config
  if (roleConfig.model || roleConfig.mode || roleConfig.temperature) {
    printHeader("Model");
    if (roleConfig.model) printField("Model", escapeForDisplay(roleConfig.model));
    printField("Mode", escapeForDisplay(roleConfig.mode || RoleMode.Primary));
    if (roleConfig.temperature != null) printField("Temperature", escapeForDisplay(String(roleConfig.temperature)));
    if (roleConfig.top_p != null) printField("Top P", escapeForDisplay(String(roleConfig.top_p)));
    if (roleConfig.variant) printField("Variant", escapeForDisplay(roleConfig.variant));
  }

  // Skills
  if (allSkills.length > 0) {
    printHeader(`Skills (${allSkills.length})`);
    const maxShow = 10;
    const shown = allSkills.slice(0, maxShow);
    for (const skill of shown) {
      console.log(`    ${dim("•")} ${escapeForDisplay(skill)}`);
    }
    if (allSkills.length > maxShow) {
      console.log(`    ${dim(`... and ${allSkills.length - maxShow} more`)}`);
    }
  }

  // Functions
  printHeader(`Functions (${allFunctions.length})`);
  console.log(`    ${allFunctions.map(escapeForDisplay).join(", ")}`);
  if (roleConfig.disable_functions && roleConfig.disable_functions.length > 0) {
    console.log(`    ${dim("disabled:")} ${roleConfig.disable_functions.map(escapeForDisplay).join(", ")}`);
  }

  // Subagents
  if (subagents.length > 0) {
    printHeader(`Subagents (${subagents.length})`);
    for (const sub of subagents) {
      const desc = sub.description ? dim(` — ${escapeForDisplay(sub.description)}`) : "";
      console.log(`    ${dim("•")} ${escapeForDisplay(sub.name)}${desc}`);
    }
  }

  // Sync status — per target (opencode, pi, dsh)
  printHeader("Sync");
  for (const t of syncTargets) {
    const label = t.label.padEnd(9);
    if (t.symlinkValid) {
      console.log(`  ${SYM_OK} ${label} Symlinked to ${dim(escapeForDisplay(shortenPath(t.linkPath)))}`);
    } else if (t.synced) {
      console.log(`  ${SYM_WARN} ${label} symlink exists but target is ${red("missing")}`);
    } else {
      const hint = t.present ? cyan(`rolebox sync ${t.target}`) : dim(escapeForDisplay(`${t.label} not detected`));
      console.log(`  ${SYM_FAIL} ${label} Not synced ${dim("—")} ${hint}`);
    }
  }

  // Integrity check
  if (integrityResult) {
    console.log("");
    if (integrityResult.passed) {
      console.log(`  ${SYM_OK} Integrity check ${green("passed")}`);
    } else {
      console.log(`  ${SYM_FAIL} Integrity check ${red("FAILED")}`);
      console.log(`    Expected: ${dim(escapeForDisplay(integrityResult.expected))}`);
      console.log(`    Actual:   ${dim(escapeForDisplay(integrityResult.actual))}`);
      process.exitCode = 1;
    }
  }

  console.log("");
}

// ── Helpers ──────────────────────────────────────────────────────

function discoverFileSubagents(rolePath: string): Array<{ name: string; description?: string }> {
  const subagentsDir = join(rolePath, "subagents");
  if (!existsSync(subagentsDir)) return [];

  const results: Array<{ name: string; description?: string }> = [];
  try {
    const entries = readdirSync(subagentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subRoleYaml = join(subagentsDir, entry.name, ROLE_YAML);
      if (existsSync(subRoleYaml)) {
        try {
          const config = yaml.load(readFileSync(subRoleYaml, "utf-8")) as { name?: string; description?: string } || {};
          results.push({ name: config.name || entry.name, description: config.description });
        } catch (err) {
          console.warn("Warning: Failed to load subagent YAML:", escapeForDisplay(subRoleYaml), escapeErrorForDisplay(err));
          results.push({ name: entry.name });
        }
      }
    }
  } catch (err) {
    // Best-effort — subagent discovery should not crash info.
    console.warn("Warning: Failed to list subagent directories:", escapeForDisplay(subagentsDir), escapeErrorForDisplay(err));
  }
  return results;
}



/**
 * Interactive flow for `rolebox info` without a role: pick an installed role
 * and return its composite spec (`registry:role`), or undefined when cancelled.
 * `prompts` is injectable for tests.
 */
export async function infoInteractive(prompts: PromptApi = clack): Promise<string | undefined> {
  assertInteractiveContext(
    "info",
    "Pass the role explicitly, e.g. `rolebox info software-architect`.",
  );

  prompts.intro("rolebox info");
  const picked = await pickInstalledRole("Select a role to inspect:", prompts);
  if (!picked) {
    prompts.cancel("Operation cancelled.");
    return undefined;
  }
  prompts.outro("");
  return picked;
}

export default defineCommand({
  meta: {
    name: "info",
    description: "Show detailed info for an installed role",
  },
  args: {
    role: {
      type: "positional",
      description: "Role ID to inspect. Omit for interactive selection",
      required: false,
    },
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
    check: {
      type: "boolean",
      description: "Verify integrity hash",
    },
  },
  async run({ args }) {
    // JSON output must stay machine-readable — an interactive picker would
    // pollute stdout, so require an explicit role in that mode.
    if (!args.role && args.json) {
      throw new Error(
        "`rolebox info --json` requires an explicit role so the JSON output stays machine-readable. Use `rolebox info <role> --json`.",
      );
    }

    let roleId: string | undefined = args.role;
    if (!roleId) {
      roleId = await infoInteractive();
      if (!roleId) return;
    }

    await info(roleId, args.json ?? false, args.check ?? false);
  },
});
