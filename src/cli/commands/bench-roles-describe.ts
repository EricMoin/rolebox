import type { BenchmarkRoleOrigin, LoadedBenchmarkSuite } from "../../benchmark/types.ts";

export interface BenchmarkRoleSourceSummary {
  roleId: string;
  source: string;
  ref: string | null;
  commit: string;
  sourceDigest: string;
  modelRewrites: BenchmarkRoleOrigin["modelRewrites"];
  /** Effective (rewritten) role snapshot digest when it is known. */
  digest?: string;
}

/**
 * Sorted origin summary for validate/doctor/check JSON output. Returns
 * undefined when the suite declares no git role sources so the existing JSON
 * shape stays byte-identical.
 */
export function describeRoleSources(
  loaded: LoadedBenchmarkSuite,
  digests: ReadonlyMap<string, string>,
): BenchmarkRoleSourceSummary[] | undefined {
  if (loaded.roleOrigins === undefined) return undefined;
  const origins = Object.values(loaded.roleOrigins)
    .sort((left, right) => (left.roleId < right.roleId ? -1 : left.roleId > right.roleId ? 1 : 0));
  return origins.map((origin) => {
    const digest = digests.get(origin.roleId);
    return {
      roleId: origin.roleId,
      source: origin.source,
      ref: origin.ref,
      commit: origin.commit,
      sourceDigest: origin.sourceDigest,
      modelRewrites: {
        route: origin.modelRewrites.route,
        files: origin.modelRewrites.files,
        lines: origin.modelRewrites.lines,
      },
      ...(digest !== undefined ? { digest } : {}),
    };
  });
}

/** Digest map over target snapshots, judge roles and the simulator role. */
export function collectRoleDigests(input: {
  targetRoles?: ReadonlyArray<{ roleId: string; digest: string }>;
  judgeRoles?: ReadonlyArray<{ id: string; digest: string }>;
  simulatorRole?: { id: string; digest: string };
}): Map<string, string> {
  const digests = new Map<string, string>();
  for (const role of input.targetRoles ?? []) digests.set(role.roleId, role.digest);
  for (const role of input.judgeRoles ?? []) digests.set(role.id, role.digest);
  if (input.simulatorRole !== undefined) digests.set(input.simulatorRole.id, input.simulatorRole.digest);
  return digests;
}
