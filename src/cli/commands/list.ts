import { defineCommand } from "citty";
import { loadLock } from "../config.ts";
import { isLocalLockEntry } from "../lock-entries.ts";
import { discoverUnmanagedLocalRoles } from "../local-roles.ts";
import { escapeForDisplay } from "../display-safety.ts";
import { writeJson, writeStdoutLine } from "../support/output.ts";

export interface ListedRoleRecord {
  role: string;
  source: "registry" | "local";
  managed: boolean;
  registry?: string;
  version?: string;
  installedAt?: string;
  integrity?: string;
  sourcePath?: string;
  location?: string;
}

/**
 * List installed roles from the lock file plus read-only unmanaged local roles
 * discovered in runtime-active rolebox directories.
 */
export function list(json: boolean): void {
  const lock = loadLock();
  const discovered = discoverUnmanagedLocalRoles({ lock });

  const records: ListedRoleRecord[] = [];
  for (const entry of lock.roles) {
    if (isLocalLockEntry(entry)) {
      records.push({
        role: entry.role,
        source: "local",
        managed: true,
        sourcePath: entry.sourcePath,
        ...(entry.installedAt !== undefined ? { installedAt: entry.installedAt } : {}),
      });
    } else {
      records.push({
        role: entry.role,
        source: "registry",
        managed: true,
        registry: entry.registry,
        version: entry.version,
        installedAt: entry.installedAt,
        integrity: entry.integrity,
      });
    }
  }
  for (const local of discovered) {
    records.push({
      role: local.role,
      source: "local",
      managed: false,
      sourcePath: local.sourcePath,
      location: local.location,
    });
  }

  if (json) {
    writeJson(records);
    return;
  }

  if (records.length === 0) {
    writeStdoutLine("No roles installed. Run `rolebox install <role>` to get started.");
    return;
  }

  writeStdoutLine("Installed roles:");
  for (const record of records) {
    const padded = escapeForDisplay(record.role).padEnd(22);
    if (record.source === "local") {
      const label = record.managed
        ? "(local)"
        : `(${escapeForDisplay(record.location ?? "local")}, unmanaged)`;
      writeStdoutLine(
        `  ${padded} ${"local".padEnd(8)}  ${label}  ${escapeForDisplay(record.sourcePath ?? "")}`,
      );
      continue;
    }
    writeStdoutLine(
      `  ${padded} ${escapeForDisplay(record.version ?? "")}  (${escapeForDisplay(record.registry ?? "")})`,
    );
  }
}

export default defineCommand({
  meta: {
    name: "list",
    description: "Show installed roles",
  },
  args: {
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
  },
  run({ args }) {
    list(args.json ?? false);
  },
});
