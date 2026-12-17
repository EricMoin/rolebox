/**
 * Shared optional-service probing for the dsh entry.
 *
 * All probes follow the same discipline: a missing, throwing or non-conforming
 * host service degrades to "absent" instead of failing plugin activation, and
 * each failed read logs its stage (`property`, `get` or `call`) for diagnosis.
 */

import { createSubLogger } from "../../../../logger.ts";

const log = createSubLogger("dsh-plugin");

/** The optional-service surface every probe reads. */
export interface DshServiceContext {
  readonly agents?: unknown;
  readonly llm?: unknown;
  readonly systemPrompt?: unknown;
  readonly skills?: unknown;
  readonly attachments?: unknown;
  readonly fs?: unknown;
  get?(name: string): unknown;
}

/** Log a failed optional-service read with the stage that failed. */
export function probeFailed(service: string, error: unknown, stage: "property" | "get" | "call"): void {
  log.debug("optional dsh service probe failed", {
    service,
    stage,
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * True when `candidate` is non-null and exposes every named member as a
 * callable function (duck-typing acceptance for an optional host service).
 */
export function hasCallable(candidate: unknown, keys: readonly string[]): boolean {
  if (candidate === null || candidate === undefined) return false;
  const record = candidate as Record<string, unknown>;
  return keys.every((key) => typeof record[key] === "function");
}

type DshServiceProperty = "agents" | "llm" | "systemPrompt" | "skills" | "attachments" | "fs";

interface OptionalServiceProbe<T> {
  /** Service name used in diagnostic logs. */
  readonly service: string;
  /** Direct context property read before named resolution, when applicable. */
  readonly property?: DshServiceProperty;
  /** Named-service keys resolved through `ctx.get`. */
  readonly names: readonly string[];
  /** Structural acceptance check for a candidate service. */
  readonly accept: (candidate: unknown) => candidate is T;
  /**
   * Keep trying later reads when a candidate is non-conforming or a read
   * throws. Property-then-named probes stop at the first defined property
   * value; the attachment probe tries every alias.
   */
  readonly continueOnRejection?: boolean;
}

/**
 * Probe an optional dsh service through the property and/or named-service
 * resolver, returning `undefined` when no candidate satisfies `accept`.
 */
export function probeOptionalService<T>(
  ctx: DshServiceContext,
  options: OptionalServiceProbe<T>,
): T | undefined {
  const continueOnRejection = options.continueOnRejection === true;
  if (options.property !== undefined) {
    let candidate: unknown;
    try {
      candidate = ctx[options.property];
    } catch (error) {
      probeFailed(options.service, error, "property");
      candidate = undefined;
    }
    if (candidate !== undefined) {
      if (options.accept(candidate)) return candidate;
      if (!continueOnRejection) return undefined;
    }
  }
  for (const name of options.names) {
    if (typeof ctx.get !== "function") {
      if (!continueOnRejection) return undefined;
      continue;
    }
    let candidate: unknown;
    try {
      candidate = ctx.get(name);
    } catch (error) {
      probeFailed(options.service, error, "get");
      if (!continueOnRejection) return undefined;
      continue;
    }
    if (options.accept(candidate)) return candidate;
    if (!continueOnRejection) return undefined;
  }
  return undefined;
}
