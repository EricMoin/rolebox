import { defineCommand } from "citty";
import { basename, resolve } from "node:path";
import { loadLock } from "../config.ts";
import { getRolePath } from "../paths.ts";
import {
  formatLockEntrySelector,
  isLocalLockEntry,
  isRegistryLockEntry,
  lockEntrySourceLabel,
} from "../lock-entries.ts";
import { displayRoleSpecPart, formatRoleSpec, parseRoleSpec } from "../role-spec.ts";
import { escapeForDisplay } from "../display-safety.ts";
import { inspectRoleDirectory, resolveInspectionTarget } from "../role-inspect.ts";
import type { RoleDiagnostic } from "../../role-diagnostics.ts";
import { writeJson, writeStdoutLine } from "../support/output.ts";
import {
  bold,
  dim,
  green,
  red,
  yellow,
  SYM_OK,
  SYM_FAIL,
  SYM_WARN,
  printField,
  shortenPath,
} from "../format.ts";
import type { LockEntry, RegistryLockEntry } from "../types.ts";

export interface DoctorRoleResult {
  role: string;
  source?: "local";
  registry?: string;
  version?: string;
  sourcePath?: string;
  path: string;
  ok: boolean;
  loaded: boolean;
  resolved: boolean;
  errors: number;
  warnings: number;
  issues: RoleDiagnostic[];
}

export interface DoctorReport {
  ok: boolean;
  target: string;
  roles: DoctorRoleResult[];
  summary: { roles: number; errors: number; warnings: number };
}

function countIssues(issues: RoleDiagnostic[]): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.severity === "error") errors++;
    else warnings++;
  }
  return { errors, warnings };
}

function makeRoleResult(
  base: {
    role: string;
    source?: "local";
    registry?: string;
    version?: string;
    sourcePath?: string;
    path: string;
  },
  inspection: {
    loaded: boolean;
    resolved: boolean;
    issues: RoleDiagnostic[];
  } | null,
  fallbackIssues: RoleDiagnostic[] = [],
): DoctorRoleResult {
  const issues = inspection?.issues ?? fallbackIssues;
  const counts = countIssues(issues);
  return {
    ...base,
    ok: counts.errors === 0,
    loaded: inspection?.loaded ?? false,
    resolved: inspection?.resolved ?? false,
    errors: counts.errors,
    warnings: counts.warnings,
    issues,
  };
}

async function diagnoseInstalledEntry(
  entry: LockEntry,
  target: string,
): Promise<DoctorRoleResult> {
  if (isLocalLockEntry(entry)) {
    const rolePath = entry.sourcePath;
    const inspection = await inspectRoleDirectory({
      roleId: entry.role,
      roleDir: rolePath,
      target,
    });
    return makeRoleResult(
      {
        role: entry.role,
        source: "local",
        sourcePath: rolePath,
        path: rolePath,
      },
      {
        loaded: inspection.loaded,
        resolved: inspection.resolved !== null,
        issues: inspection.issues,
      },
    );
  }

  let rolePath: string;
  try {
    rolePath = getRolePath(entry.registry, entry.role, entry.version);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return makeRoleResult(
      {
        role: entry.role,
        registry: entry.registry,
        version: entry.version,
        path: "(invalid role path)",
      },
      null,
      [{
        severity: "error",
        code: "role-path",
        message: `Cannot resolve the installed role path: ${reason}`,
      }],
    );
  }

  const inspection = await inspectRoleDirectory({
    roleId: entry.role,
    roleDir: rolePath,
    target,
  });
  return makeRoleResult(
    {
      role: entry.role,
      registry: entry.registry,
      version: entry.version,
      path: rolePath,
    },
    {
      loaded: inspection.loaded,
      resolved: inspection.resolved !== null,
      issues: inspection.issues,
    },
  );
}

function selectInstalledEntry(
  spec: string,
  command: "doctor",
): LockEntry {
  const parsed = parseRoleSpec(spec);
  const roleId = parsed.roleId;
  const roleLabel = displayRoleSpecPart(spec, roleId);
  const allForRole = loadLock().roles.filter((entry) => entry.role === roleId);
  let entries: LockEntry[];
  if (parsed.registry === "local") {
    entries = allForRole.filter(isLocalLockEntry);
    if (entries.length === 0) {
      entries = allForRole.filter(
        (entry): entry is RegistryLockEntry =>
          isRegistryLockEntry(entry) && entry.registry === "local",
      );
    }
  } else if (parsed.registry !== undefined) {
    entries = allForRole.filter(
      (entry): entry is RegistryLockEntry =>
        isRegistryLockEntry(entry) && entry.registry === parsed.registry,
    );
  } else {
    entries = allForRole;
  }

  if (entries.length === 0) {
    throw new Error(`Role "${roleLabel}" is not installed. Run \`rolebox list\` to see installed roles.`);
  }
  if (parsed.version !== undefined) {
    const matching = entries.filter(
      (entry): entry is RegistryLockEntry =>
        isRegistryLockEntry(entry) && entry.version === parsed.version,
    );
    if (matching.length === 0) {
      const versions = entries
        .filter(isRegistryLockEntry)
        .map((entry) => escapeForDisplay(entry.version));
      if (versions.length === 0) {
        throw new Error(
          `Role '${roleLabel}' is a local role and has no versions; remove the @version specifier.`,
        );
      }
      throw new Error(
        `Role '${roleLabel}' is installed at version(s) ${versions.join(", ")}, not requested version '${escapeForDisplay(parsed.version)}'.`,
      );
    }
    entries = matching;
  }
  if (entries.length > 1) {
    const first = entries[0]!;
    const example =
      parsed.version !== undefined && isRegistryLockEntry(first)
        ? formatRoleSpec({ registry: first.registry, roleId, version: parsed.version })
        : formatLockEntrySelector(first);
    throw new Error(
      `Role '${roleLabel}' is installed from more than one source: ${entries.map((e) => escapeForDisplay(lockEntrySourceLabel(e))).join(", ")} — specify one, e.g. 'rolebox ${command} ${escapeForDisplay(example)}'`,
    );
  }
  return entries[0]!;
}

export async function doctor(args: {
  role?: string;
  path?: string;
  target?: string;
  json?: boolean;
} = {}): Promise<void> {
  const target = resolveInspectionTarget(args.target);
  if (args.path !== undefined && args.role !== undefined) {
    throw new Error("Pass either a role specifier or --path <role-dir>, not both.");
  }

  const roles: DoctorRoleResult[] = [];

  if (args.path !== undefined) {
    const roleDir = resolve(process.cwd(), args.path);
    const roleId = basename(roleDir) || "role";
    const inspection = await inspectRoleDirectory({ roleId, roleDir, target });
    roles.push(
      makeRoleResult(
        { role: roleId, path: roleDir },
        {
          loaded: inspection.loaded,
          resolved: inspection.resolved !== null,
          issues: inspection.issues,
        },
      ),
    );
  } else if (args.role !== undefined) {
    const entry = selectInstalledEntry(args.role, "doctor");
    roles.push(await diagnoseInstalledEntry(entry, target));
  } else {
    const lock = loadLock();
    for (const entry of lock.roles) {
      roles.push(await diagnoseInstalledEntry(entry, target));
    }
  }

  let errors = 0;
  let warnings = 0;
  for (const role of roles) {
    errors += role.errors;
    warnings += role.warnings;
  }
  const report: DoctorReport = {
    ok: errors === 0,
    target,
    roles,
    summary: { roles: roles.length, errors, warnings },
  };

  if (args.json === true) {
    writeJson(report);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  writeStdoutLine("");
  writeStdoutLine(bold("Role diagnostics"));
  printField("Target", escapeForDisplay(target));
  printField("Scope", escapeForDisplay(
    args.path !== undefined
      ? shortenPath(resolve(process.cwd(), args.path))
      : args.role !== undefined
        ? displayRoleSpecPart(args.role, args.role)
        : "installed roles",
  ));

  if (roles.length === 0) {
    writeStdoutLine("");
    writeStdoutLine(dim("No roles installed to diagnose. Run `rolebox install <role>` or pass --path <role-dir>."));
    writeStdoutLine("");
    return;
  }

  writeStdoutLine("");
  for (const role of roles) {
    const identity = role.registry && role.version
      ? `${role.role} (${role.registry}@${role.version})`
      : role.source === "local"
        ? `${role.role} (local)`
        : role.role;
    const sym = role.ok
      ? role.warnings > 0 ? yellow(SYM_WARN) : green(SYM_OK)
      : red(SYM_FAIL);
    writeStdoutLine(`  ${sym} ${bold(escapeForDisplay(identity))} ${dim("—")} ${escapeForDisplay(shortenPath(role.path))}`);
    for (const issue of role.issues) {
      const issueSym = issue.severity === "error" ? red(SYM_FAIL) : yellow(SYM_WARN);
      const asset = issue.asset ? `${dim(escapeForDisplay(issue.asset))}: ` : "";
      writeStdoutLine(
        `      ${issueSym} ${dim(`[${escapeForDisplay(issue.code)}]`)} ${asset}${escapeForDisplay(issue.message)}`,
      );
    }
  }

  writeStdoutLine("");
  const summaryText = `${roles.length} role(s): ${errors} error(s), ${warnings} warning(s)`;
  writeStdoutLine(report.ok ? `  ${green(SYM_OK)} ${summaryText}` : `  ${red(SYM_FAIL)} ${summaryText}`);
  writeStdoutLine("");
  if (!report.ok) process.exitCode = 1;
}

export default defineCommand({
  meta: {
    name: "doctor",
    description: "Diagnose installed roles and local role directories",
  },
  args: {
    role: {
      type: "positional",
      description: "Installed role spec to diagnose (default: all installed roles)",
      required: false,
    },
    path: {
      type: "string",
      description: "Diagnose a local role directory instead of installed roles",
    },
    target: {
      type: "string",
      description: "Harness target whose model catalog and global assets are resolved (default: opencode)",
    },
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
  },
  async run({ args }) {
    await doctor({
      role: args.role,
      path: args.path,
      target: args.target,
      json: args.json,
    });
  },
});
