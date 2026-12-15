/**
 * Structured benchmark configuration error.
 *
 * Raised by the parent-process loader and the pre-run verification step; the
 * CLI reports it and exits 2 because the suite is unusable, not because a
 * model produced a wrong answer.
 */
export class BenchmarkSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchmarkSpecError";
  }
}
