/**
 * Structured benchmark configuration/verification error.
 *
 * Raised by the parent-process loader and the pre-run verification step; the
 * suite is unusable, not because a model produced a wrong answer. The CLI
 * reports configuration/schema failures with exit 2 by default; `bench roles
 * check` uses exit 1 for lock/install/content drift and digest verification
 * failures (see the `exitCode` classification below).
 */
export class BenchmarkSpecError extends Error {
  /**
   * CLI classification for `bench roles check`: `2` for usage/configuration/
   * schema/IO/infrastructure failures, `1` for lock/install/content drift and
   * digest verification failures. Defaults to `2` (configuration/schema).
   */
  readonly exitCode: 1 | 2;

  constructor(message: string, options?: { exitCode?: 1 | 2 }) {
    super(message);
    this.name = "BenchmarkSpecError";
    this.exitCode = options?.exitCode ?? 2;
  }
}

/**
 * Environment/dependency failure while resolving a git role source (missing or
 * unstartable git, unreachable source, unavailable cache, offline cache miss).
 *
 * Distinct from BenchmarkSpecError (configuration/content is invalid): a caller
 * may retry an infrastructure failure once the environment is fixed, while an
 * invalid suite/lock/role tree must be corrected by the author.
 */
export class BenchmarkRoleSourceInfraError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BenchmarkRoleSourceInfraError";
  }
}
