/**
 * Report a file observation the hashline tool actually performed.
 *
 * The canonical context's `observeFile` port is OPTIONAL: a host that can
 * observe file activity (DSH `fs/observed`) installs it, every other host
 * leaves it undefined and this is a no-op — the tools behave exactly as before.
 *
 * OBSERVATION IS EVIDENCE, NEVER A TOOL FAILURE. Any error from the port (or
 * its listener) is swallowed here so a host observation problem can never turn
 * a completed read or write into a failed tool call. Only the physical path and
 * `present` / `absent` are forwarded: never content, edits, versions, arguments
 * or prompts.
 */
import type { CanonicalFileObservation, CanonicalToolContext } from "../platform/types.ts";

export async function reportHashlineFileObservation(
  context: Pick<CanonicalToolContext, "observeFile"> | undefined | null,
  event: CanonicalFileObservation,
): Promise<void> {
  try {
    await context?.observeFile?.(Object.freeze({ path: event.path, kind: event.kind }));
  } catch {
    /* observation is evidence, never a tool failure */
  }
}
