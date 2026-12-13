/**
 * Shared structural contract for the dsh web routes.
 *
 * The role-switch, monitor, logs and copilot surfaces consume the host web
 * server structurally (duck typing) — no `@deepseek-ai/*` import — and share
 * the `/rolebox` prefix, registrable route shape and record guard. Keeping
 * them here lets sibling feature routes depend on one vocabulary instead of
 * importing each other's module.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/** Top-level route prefix shared by the composed dsh web surfaces. */
export const ROLEBOX_ROUTE_PREFIX = "/rolebox";

/** Structural record guard. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Structural `WebRoute` from `@deepseek-ai/dsh-host-webserver` — consumed by
 * duck typing, never imported from the package.
 */
export interface DshWebRouteLike {
  kind: "exact" | "prefix";
  path: string;
  handler(
    req: IncomingMessage,
    res: ServerResponse,
  ): void | Promise<void>;
}

/**
 * Structural `ctx.webServer` registrar surface from
 * `@deepseek-ai/dsh-host-webserver` — `register(route)` returns a disposer.
 */
export interface DshWebServerRouteRegistrar {
  register(route: DshWebRouteLike): () => void;
}
