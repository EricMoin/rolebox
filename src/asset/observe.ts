/**
 * Report one real asset-load attempt a rolebox loader performed.
 *
 * The canonical context's `observeAssetLoad` port is OPTIONAL: the DSH adapter
 * installs it so the structured outcome can ride the tool result into the
 * host's durable result metadata; every other host leaves it undefined and
 * this is a no-op — the tools behave exactly as before.
 *
 * OBSERVATION IS EVIDENCE, NEVER A TOOL FAILURE. Any error from the port (or
 * its listener) is swallowed here so a host observation problem can never turn
 * a completed load into a failed tool call. Only the asset kind, name, success
 * and a closed-enum error category are forwarded: never content, paths,
 * arguments or error text.
 */
import type { CanonicalAssetLoadObservation, CanonicalToolContext } from "../platform/types.ts";

export async function reportAssetLoad(
  context: Pick<CanonicalToolContext, "observeAssetLoad"> | undefined | null,
  event: CanonicalAssetLoadObservation,
): Promise<void> {
  try {
    const frozen: CanonicalAssetLoadObservation = Object.freeze({
      kind: event.kind,
      name: event.name,
      ok: event.ok,
      ...(event.error !== undefined ? { error: event.error } : {}),
    });
    await context?.observeAssetLoad?.(frozen);
  } catch {
    /* observation is evidence, never a tool failure */
  }
}
