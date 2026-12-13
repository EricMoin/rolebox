// Partial path mocks preserve every real export and override only fixture directories.
// `?real` bypasses the test's `vi.doMock(".../cli/paths")` (vitest.config.ts
// compiles query-suffixed TS imports to the real module). The static namespace
// is typed through the canonical module because the ambient declaration cannot
// re-export a relative module itself.
import * as _REAL_PATHS_QUERY from "../../src/cli/paths.ts?real";
import type * as PathsModule from "../../src/cli/paths.ts";

const _REAL_PATHS = _REAL_PATHS_QUERY as unknown as typeof PathsModule;

export interface PathsMockOpts {
  /** Override for getDataDir. */
  getDataDir?: () => string;
  /** Override for getConfigDir. */
  getConfigDir?: () => string;
  /** Additional named exports to override (e.g. getSyncTarget, getTargetSkillsDir). */
  extra?: Record<string, unknown>;
}

/** Return a sync mock factory payload — spreads the full real module, overrides only what's given. */
export function createPathsMockPayload(opts: PathsMockOpts = {}): Record<string, unknown> {
  return {
    ..._REAL_PATHS,
    ...(opts.getDataDir ? { getDataDir: opts.getDataDir } : {}),
    ...(opts.getConfigDir ? { getConfigDir: opts.getConfigDir } : {}),
    ...(opts.extra ?? {}),
  };
}
