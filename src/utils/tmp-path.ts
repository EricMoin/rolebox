/**
 * Collision-free sibling temporary paths for atomic writes.
 *
 * This lives in utils so lower-layer helpers (`workspace-path`) can build
 * temporary names without depending upward on the function runtime; the
 * historical `function/fs-util.ts` export remains as a compatibility re-export.
 */

/** Monotonic per-process counter — part of the per-write unique temp path. */
let tmpSeq = 0;

/**
 * Build a collision-free sibling temp path for `target`.
 *
 * The temp name is unique per write (`target.<pid>.<seq>.<rand>.tmp`), so
 * concurrent writers to the same target never share one temp file. Sharing a
 * single `target.tmp` allowed an in-flight async write to race a later write's
 * rename sequence, letting a stale write land last (or throw ENOENT on rename).
 */
export function uniqueTmpPath(target: string): string {
  tmpSeq += 1;
  return `${target}.${process.pid}.${tmpSeq}.${Math.random().toString(36).slice(2)}.tmp`;
}
