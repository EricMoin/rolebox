/**
 * DSH file-observation bridge.
 *
 * Tools that perform real file activity through their own I/O (the rolebox
 * hashline tools) report WHAT they really did — the physical path and whether
 * content was present or proven absent — through the canonical
 * `observeFile` port. This module turns that report into a real host
 * `fs/observed` event: the host's own `ctx.fs` resolves the path into its
 * stable target and supplies the host version token, and the ORIGINAL DSH tool
 * run context is passed as the event's actor so the observation-policy layer
 * and every consumer see the real session, tool name and call id.
 *
 * STRUCTURAL ONLY: no `@deepseek-ai/*` value import, consistent with the rest
 * of the adapter. A host without an `fs` service installs no reporter; a
 * reporting failure is swallowed and can never fail the tool call.
 */
import { probeFileSystem } from "../entry/service-probes.ts";
import type { DshServiceContext } from "../entry/probe-helpers.ts";
import type { DshToolRunContext } from "./tool-types.ts";

export interface DshFileObservationEvent {
  readonly path: string;
  readonly kind: "present" | "absent";
}

export type DshFileObservationReporter = (
  exec: DshToolRunContext,
  event: DshFileObservationEvent,
) => void | Promise<void>;

/** The structural host context this bridge consumes (a DshPluginContext satisfies it). */
export interface DshFileObservationContext extends DshServiceContext {
  emit?(event: string, ...args: unknown[]): void;
}

/**
 * Build the host reporter for one DSH plugin context, or `undefined` when no
 * filesystem service is mounted (the canonical port then stays unset).
 */
export function createDshFileObservationReporter(
  ctx: DshFileObservationContext,
): DshFileObservationReporter | undefined {
  const fs = probeFileSystem(ctx);
  if (fs === undefined) return undefined;
  return async (exec, event) => {
    try {
      const cwd = exec.agent?.session?.header?.cwd;
      const target = await fs.resolve(
        event.path,
        typeof cwd === "string" && cwd.length > 0 ? { cwd } : undefined,
      );
      if (event.kind === "absent") {
        ctx.emit?.("fs/observed", target, Object.freeze({ kind: "absent" as const }), exec);
        return;
      }
      // The stat proves a present observation from the host's own metadata; a
      // target that is absent, a directory or another special file is NOT
      // reported as a present file (no fabricated version is ever emitted).
      const info = await fs.stat(target);
      if (info === undefined || info.type !== "file" || info.version === undefined) return;
      ctx.emit?.(
        "fs/observed",
        target,
        Object.freeze({ kind: "present" as const, version: info.version }),
        exec,
      );
    } catch {
      /* observation is evidence, never a tool failure */
    }
  };
}
