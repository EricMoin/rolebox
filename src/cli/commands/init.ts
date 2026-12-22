import { defineCommand } from "citty";
import { basename, join, resolve } from "node:path";
import { checkTargetDir, deriveRoleId, validateInitRoleId, validateInitSubagentName } from "./init/init-utils.ts";
import { assertSafePathSegment } from "../paths.ts";
import { addToLock } from "../config.ts";
import { findActiveRoleboxParent } from "../local-roles.ts";
import { scaffoldRole } from "./init/init-scaffold.ts";
import { runInteractiveWizard } from "./init/init-prompts.ts";
import { templates } from "../templates/index.ts";
import type { InitConfig, TemplateType } from "../templates/index.ts";
import { ROLE_YAML } from "../../constants.ts";
import {
  escapeErrorForDisplay,
  sanitizeErrorForDisplay,
  sanitizeTextForDisplay,
} from "../display-safety.ts";
import { writeStdoutLine } from "../support/output.ts";

const VALID_TEMPLATES = Object.keys(templates) as TemplateType[];

/**
 * Parse the `--subagents` value (comma-separated string or repeated-flag
 * string[]) into validated display names.
 */
export function parseSubagentNamesArg(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const rawItems = Array.isArray(value) ? value : [value];
  const tokens: string[] = [];
  for (const raw of rawItems) {
    for (const token of raw.split(",")) {
      const trimmed = token.trim();
      if (trimmed === "") {
        throw new Error(
          `Invalid --subagents value '${sanitizeTextForDisplay(Array.isArray(value) ? value.join(",") : value)}': empty subagent name`,
        );
      }
      tokens.push(trimmed);
    }
  }
  if (tokens.length === 0) {
    throw new Error("--subagents requires at least one subagent name");
  }
  if (tokens.length > 10) {
    throw new Error("--subagents accepts at most 10 names");
  }
  const displays: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const validation = validateInitSubagentName(token);
    if (!validation.ok) {
      throw new Error(
        `Invalid subagent name '${sanitizeTextForDisplay(token)}': ${sanitizeTextForDisplay(validation.error)}`,
      );
    }
    if (seen.has(validation.value.normalized)) {
      throw new Error(
        `Duplicate subagent name '${sanitizeTextForDisplay(validation.value.display)}' (normalizes to '${validation.value.normalized}')`,
      );
    }
    seen.add(validation.value.normalized);
    displays.push(validation.value.display);
  }
  return displays;
}

const SUBAGENT_FLAG_NAMES = new Set(["--subagents", "--subagent"]);

/**
 * Collect every value passed through `--subagents`/`--subagent`, in
 * command-line order.
 *
 * citty delegates parsing to node:util.parseArgs, which keeps only the last
 * value of a repeated string option, so the command cannot see the earlier
 * occurrences through `args`. Reading the raw argv recovers all of them; the
 * existing `parseSubagentNamesArg` still owns token splitting and validation.
 * Both `--flag value` and `--flag=value` are accepted. Returns `undefined` when
 * the flag is absent so the direct `init()` API keeps its exact behavior.
 */
export function collectSubagentFlagValues(rawArgs: readonly string[]): string[] | undefined {
  let values: string[] | undefined;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("--")) continue;
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (!SUBAGENT_FLAG_NAMES.has(name)) continue;
    values ??= [];
    if (equals !== -1) {
      values.push(arg.slice(equals + 1));
      continue;
    }
    const next = rawArgs[i + 1];
    if (next === undefined) {
      // node:util.parseArgs reports a bare string option as `true`; citty
      // coerces that to an empty string, which validation rejects.
      values.push("");
      continue;
    }
    values.push(next);
    i++;
  }
  return values;
}

export async function init(
  nameArg: string | undefined,
  yes: boolean,
  templateArg: string | undefined,
  subagentArg?: string | string[],
): Promise<void> {
  // Validate the directory operand before any target path is computed so
  // `../outside` or separator-bearing values cannot escape cwd. A simple
  // legal relative name still creates ./<name>.
  if (nameArg !== undefined) assertSafePathSegment(nameArg, "role name");

  // -----------------------------------------------------------------------
  // 1. Validate template type
  // -----------------------------------------------------------------------
  let templateType: TemplateType = "standard";
  let templateExplicit = false;

  if (templateArg) {
    if (!(VALID_TEMPLATES as string[]).includes(templateArg)) {
      throw new Error(
        `Unknown template '${sanitizeTextForDisplay(templateArg)}'. Valid options: ${VALID_TEMPLATES.join(", ")}`,
      );
    }
    templateType = templateArg as TemplateType;
    templateExplicit = true;
  }

  // -----------------------------------------------------------------------
  // 2. Validate CLI-provided subagent names before any write
  // -----------------------------------------------------------------------
  const hasSubagentArg = subagentArg !== undefined;
  const providedSubagents = hasSubagentArg ? parseSubagentNamesArg(subagentArg) : undefined;
  if (yes && templateType !== "subagents" && hasSubagentArg) {
    throw new Error("`--subagents` is only supported with `--template subagents`");
  }
  if (yes && templateType === "subagents" && (providedSubagents === undefined || providedSubagents.length === 0)) {
    throw new Error(
      "The subagents template requires at least one subagent name: pass `--subagents <name>[,<name>...]`.",
    );
  }

  // -----------------------------------------------------------------------
  // 3. Collect configuration
  // -----------------------------------------------------------------------
  let config: InitConfig;
  let targetDir: string;

  if (yes) {
    const rawName = nameArg ?? deriveRoleId(basename(process.cwd()));
    const validation = validateInitRoleId(rawName);

    if (!validation.ok) {
      throw new Error(
        `Invalid role name '${sanitizeTextForDisplay(rawName)}': ${sanitizeTextForDisplay(validation.error)}`,
      );
    }

    const roleName = validation.value.normalized;
    const roleId = validation.value.normalized;

    config = {
      name: roleName,
      roleId,
      description: `A ${templateType} role created with rolebox init`,
    };
    if (providedSubagents !== undefined) config.subagentNames = providedSubagents;

    targetDir = nameArg ? join(process.cwd(), nameArg) : process.cwd();
  } else {
    const wizardDefaults: Partial<InitConfig> = { name: nameArg };
    if (providedSubagents !== undefined) wizardDefaults.subagentNames = providedSubagents;
    const wizardResult = await runInteractiveWizard(wizardDefaults, {
      template: templateExplicit ? templateType : undefined,
    });

    if (wizardResult === null) {
      return;
    }

    const { template: selectedTemplate, ...wizardConfig } = wizardResult;
    config = wizardConfig;
    templateType = selectedTemplate;
    targetDir = nameArg ? join(process.cwd(), nameArg) : process.cwd();
  }

  // -----------------------------------------------------------------------
  // 4. Check target directory
  // -----------------------------------------------------------------------
  const dirState = checkTargetDir(targetDir);

  if (dirState.hasRoleYaml) {
    throw new Error(
      `Target directory already contains a ${ROLE_YAML}: ${sanitizeTextForDisplay(targetDir)}`,
    );
  }

  // -----------------------------------------------------------------------
  // 5. Scaffold the role
  // -----------------------------------------------------------------------
  await scaffoldRole(targetDir, config, templateType);

  // -----------------------------------------------------------------------
  // 6. Register the authored directory as a local lock entry
  // -----------------------------------------------------------------------
  const sourcePath = resolve(targetDir);
  try {
    addToLock({
      role: config.roleId,
      source: "local",
      sourcePath,
      installedAt: new Date().toISOString(),
    });
  } catch (error) {
    throw new Error(
      `Role files were created at ${sanitizeTextForDisplay(sourcePath)}, but registering the local role failed: ${escapeErrorForDisplay(error)}`,
      { cause: sanitizeErrorForDisplay(error) },
    );
  }

  // -----------------------------------------------------------------------
  // 7. Print success and the next step that matches where the role lives
  // -----------------------------------------------------------------------
  const activeRoot = findActiveRoleboxParent(sourcePath);
  writeStdoutLine(`\u2713 Created ${templateType} role at ${sanitizeTextForDisplay(targetDir)}`);
  writeStdoutLine(
    `\u2713 Registered local role '${sanitizeTextForDisplay(config.roleId)}' (${sanitizeTextForDisplay(sourcePath)})`,
  );
  if (activeRoot?.locationKind === "harness") {
    writeStdoutLine(
      `Role is already active in the ${sanitizeTextForDisplay(activeRoot.location)} rolebox directory; no sync needed.`,
    );
  } else if (activeRoot?.locationKind === "workspace") {
    writeStdoutLine(
      `Role is already active in the workspace rolebox directory (${sanitizeTextForDisplay(activeRoot.dir)}); no sync needed for this workspace. Run \`rolebox sync <target>\` to deploy it outside this workspace too.`,
    );
  } else {
    writeStdoutLine(`Run \`rolebox sync\` to deploy`);
  }
}

export default defineCommand({
  meta: {
    name: "init",
    description: "Scaffold a new role interactively",
  },
  args: {
    name: {
      type: "positional",
      required: false,
      description: "Role name",
    },
    yes: {
      type: "boolean",
      alias: ["y"],
      description: "Skip prompts, use sensible defaults",
    },
    template: {
      type: "enum",
      alias: ["t"],
      description: "Template type",
      options: VALID_TEMPLATES,
    },
    subagents: {
      type: "string",
      alias: "subagent",
      description: "Comma-separated subagent names for --template subagents (repeatable)",
    },
  },
  async run({ args, rawArgs }) {
    const subagents = collectSubagentFlagValues(rawArgs) ?? args.subagents;
    await init(args.name, args.yes ?? false, args.template, subagents);
  },
});
