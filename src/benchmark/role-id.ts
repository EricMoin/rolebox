/**
 * The single role-identifier rule shared by the suite loader, the role
 * snapshotter, the judge transport and the run-record validator. Keeping one
 * copy means a role id accepted at load cannot be rejected later (or the
 * reverse) as the benchmark grows new role surfaces.
 */

/** Role ids are directory basenames; `--` is reserved for subagent ids. */
export const BENCHMARK_ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isBenchmarkRoleId(value: string): boolean {
  return BENCHMARK_ROLE_ID_PATTERN.test(value) && !value.includes("--");
}
