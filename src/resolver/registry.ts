/**
 * Centralized registry for resolved role artifacts.
 *
 * Previously these Maps lived in src/index.ts, causing a circular dependency
 * when leaf modules (e.g., function-state.ts) needed to look up role functions.
 * By placing them in the resolver layer, the dependency direction is correct:
 * leaf modules → resolver/registry (domain layer), not leaf → entry point.
 */
import type { ResolvedFunction } from "../types.ts";
import type { OpenRoleEntry } from "./open-roles.ts";

/** Map of roleId/subagentId → resolved functions for that agent. */
export let roleFunctionsMap = new Map<string, ResolvedFunction[]>();

/**
 * Make the caller's resolved-function map the canonical registry map.
 *
 * Production entries import this shared map and pass it back into bootstrap,
 * making the binding a no-op. Callers that own a separate context map (tests
 * or embedders) still get one source of truth by binding the live exported
 * binding to that map instead of leaving the exported table stale.
 */
export function bindRoleFunctionsMap(map: Map<string, ResolvedFunction[]>): void {
  if (roleFunctionsMap !== map) roleFunctionsMap = map;
}

/** Top-level teammate directory; legacy name retained for compatibility. */
export const roleOpenRegistry = new Map<string, OpenRoleEntry>();
