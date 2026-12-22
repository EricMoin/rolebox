import { defineCommand } from "citty";
import { withSubcommandDispatch } from "../command-dispatch.ts";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { benchmarkSuiteTargets, collectGitRoleReferences, loadBenchmarkSuite } from "../../benchmark/spec.ts";
import { snapshotBenchmarkTargetRoles } from "../../benchmark/snapshot.ts";
import { BenchmarkRoleSourceInfraError, BenchmarkSpecError } from "../../benchmark/errors.ts";
import {
  RoleSourceResolver,
  isFullGitCommit,
  lockGitRoleReference,
  readSuiteLock,
  writeSuiteLock,
  type SuiteRoleLockEntry,
} from "../../benchmark/role-source.ts";
import { describeRoleSources } from "./bench-roles-describe.ts";
import { escapeErrorForDisplay } from "../display-safety.ts";
import { reportFailureLine } from "../support/errors.ts";
import { writeJson, writeStderrLine } from "../support/output.ts";

const suiteArg = { type: "positional" as const, required: false, description: "Suite directory or suite.yaml" };

function controlledError(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? escapeErrorForDisplay(error)
    : "the operation failed";
}

/**
 * `bench roles check` exit classification: explicit usage/configuration/schema/
 * IO/infrastructure failures exit 2; lock/install/content drift and digest
 * verification failures exit 1. Plain content validation errors from role
 * snapshots stay verification failures (1).
 */
function checkExitCode(error: unknown): number {
  if (error instanceof BenchmarkSpecError) return error.exitCode;
  if (error instanceof BenchmarkRoleSourceInfraError) return 2;
  if (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string") return 2;
  return 1;
}

async function resolveSuitePath(input: string): Promise<{ suiteDirectory: string; suitePath: string }> {
  const inputPath = resolve(input);
  const info = await stat(inputPath);
  const suitePath = info.isDirectory() ? join(inputPath, "suite.yaml") : inputPath;
  return { suiteDirectory: dirname(suitePath), suitePath };
}

function declaredLockRef(reference: { ref?: string; commit?: string }): string | null {
  return reference.commit !== undefined ? null : reference.ref ?? null;
}

function exactCommitOf(reference: { ref?: string; commit?: string }): string | null {
  if (reference.commit !== undefined) return reference.commit;
  if (reference.ref !== undefined && isFullGitCommit(reference.ref)) return reference.ref;
  return null;
}

const lockCommand = defineCommand({
  meta: { name: "lock", description: "Resolve git role references and write the suite roles.lock.json" },
  args: {
    suite: suiteArg,
    role: { type: "string", description: "Recompute only this role id; other lock entries must already be valid" },
    offline: { type: "boolean", default: false, description: "Resolve only exact commits that are cached or already locked" },
    json: { type: "boolean", description: "Output as JSON (default)" },
  },
  async run({ args }) {
    if (args.suite === undefined || args.suite.length === 0) {
      writeStderrLine("Missing suite argument; usage: rolebox bench roles lock <suite> [--role <roleId>] [--offline]");
      process.exitCode = 2;
      return;
    }
    try {
      const collection = await collectGitRoleReferences(args.suite);
      const existing = await readSuiteLock(collection.suiteDirectory);
      const existingMap = new Map((existing?.roles ?? []).map((entry) => [entry.roleId, entry]));
      const known = new Map(collection.references.map((reference) => [reference.roleId, reference]));
      if (args.role !== undefined && !known.has(args.role)) {
        const list = [...known.keys()].sort().join(", ") || "none";
        throw new BenchmarkSpecError(`Unknown role "${args.role}"; known git roles: ${list}`);
      }
      if (args.role !== undefined) {
        for (const extra of existingMap.keys()) {
          if (!known.has(extra)) {
            throw new BenchmarkSpecError(
              `roles.lock.json is stale (unexpected entry for ${extra}); run rolebox bench roles lock <suite>`,
            );
          }
        }
      }
      const entries: SuiteRoleLockEntry[] = [];
      for (const reference of collection.references) {
        const existingEntry = existingMap.get(reference.roleId) ?? null;
        if (args.role !== undefined && reference.roleId !== args.role) {
          if (existingEntry === null) {
            throw new BenchmarkSpecError(
              `roles.lock.json is stale (missing entry for ${reference.roleId}); run rolebox bench roles lock <suite> without --role`,
            );
          }
          if (existingEntry.source !== reference.source || existingEntry.ref !== declaredLockRef(reference.reference)) {
            throw new BenchmarkSpecError(
              `roles.lock.json is stale (role "${reference.roleId}" differs); run rolebox bench roles lock <suite>`,
            );
          }
          const exact = exactCommitOf(reference.reference);
          if (exact !== null && existingEntry.commit !== exact) {
            throw new BenchmarkSpecError(
              `roles.lock.json is stale (role "${reference.roleId}" commit differs); run rolebox bench roles lock <suite>`,
            );
          }
          entries.push(existingEntry);
          continue;
        }
        const entry = await lockGitRoleReference({
          suiteDirectory: collection.suiteDirectory,
          reference: reference.reference,
          offline: args.offline === true,
          existingEntry,
        });
        entries.push(entry);
      }
      const sorted = [...entries].sort((left, right) => (left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0));
      await writeSuiteLock(collection.suiteDirectory, { schemaVersion: 1, roles: sorted });
      writeJson({
        suite: collection.suiteId,
        lock: "roles.lock.json",
        roles: sorted.map((entry) => ({
          roleId: entry.roleId,
          source: entry.source,
          ref: entry.ref,
          commit: entry.commit,
          sourceDigest: entry.sourceDigest,
          files: entry.files,
          bytes: entry.bytes,
        })),
      }, 2);
    } catch (error) {
      reportFailureLine(controlledError(error), { prefix: false, exitCode: 2 });
    }
  },
});

const checkCommand = defineCommand({
  meta: { name: "check", description: "Verify suite git role references, lock and cache offline" },
  args: { suite: suiteArg, json: { type: "boolean", description: "Output as JSON (default)" } },
  async run({ args }) {
    if (args.suite === undefined || args.suite.length === 0) {
      writeStderrLine("Missing suite argument; usage: rolebox bench roles check <suite>");
      process.exitCode = 2;
      return;
    }
    let resolved: { suiteDirectory: string; suitePath: string };
    try {
      resolved = await resolveSuitePath(args.suite);
      await stat(resolved.suitePath);
    } catch {
      writeStderrLine("Benchmark suite does not exist");
      process.exitCode = 2;
      return;
    }
    const resolver = new RoleSourceResolver({
      suiteDirectory: resolved.suiteDirectory,
      offline: true,
      readOnlyCache: true,
    });
    try {
      const loaded = await loadBenchmarkSuite(resolved.suitePath, { roleSourceResolver: resolver });
      const targets = benchmarkSuiteTargets(loaded);
      const snapshot = await snapshotBenchmarkTargetRoles(targets.map((target) => ({
        primaryDirectory: target.roleDirectory,
        teammateDirectories: target.roleDirectories.slice(1),
      })));
      const digests = new Map<string, string>();
      for (const target of snapshot.targets) {
        for (const role of target.roles) digests.set(role.roleId, role.digest);
      }
      for (const role of loaded.judge?.roles ?? []) digests.set(role.id, role.digest);
      if (loaded.interaction?.simulator?.role !== undefined) {
        digests.set(loaded.interaction.simulator.role.id, loaded.interaction.simulator.role.digest);
      }
      writeJson({
        valid: true,
        suite: loaded.suite.id,
        roleSources: describeRoleSources(loaded, digests) ?? [],
      }, 2);
    } catch (error) {
      reportFailureLine(controlledError(error), { prefix: false, exitCode: checkExitCode(error) });
    } finally {
      await resolver.dispose();
    }
  },
});

export default withSubcommandDispatch(defineCommand({
  meta: { name: "roles", description: "Inspect and lock git role sources referenced by a benchmark suite" },
  subCommands: {
    lock: lockCommand,
    check: checkCommand,
  },
}));
