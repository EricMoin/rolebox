/**
 * DshCopilotSuggestWebRoute — structural HTTP adapter for the composer draft
 * suggester.
 *
 * This is NOT its own prefix registration. The dsh host webserver rejects a
 * duplicate `prefix /rolebox`, so the route is composed into the plugin's ONE
 * existing `/rolebox` registration and is only consulted when it
 * {@link DshCopilotSuggestWebRoute.owns the request}:
 *
 *   let handled = false;
 *   webServer.register({
 *     kind: "prefix", path: "/rolebox",
 *     handler: (req, res) => suggestRoute.owns(req)
 *       ? suggestRoute.handle(req, res)
 *       : roleSwitchRoute.handle(req, res),
 *   });
 *
 * REST contract:
 *
 *   - `POST /rolebox/copilot/suggest` — body
 *     `{ session: string, intent?: "auto" | "manual" }`.
 *       `200 { ok: true, status: "suggested", text, model, ms }`
 *       `200 { ok: true, status: "none" }`
 *       `200 { ok: true, status: "disabled", reason }`
 *       `400 { ok: false, error }` — malformed JSON / missing or empty session /
 *         an `intent` that is neither `"auto"` nor `"manual"`
 *       `404 { ok: false, error }` — unknown session (from the suggester)
 *       `405 { ok: false, error }` — known path, non-POST method
 *       `413 { ok: false, error }` — body over 8192 bytes
 *       `500 { ok: false, error }` — unexpected failure
 *
 * The optional `intent` says WHY the browser asked: an absent field means
 * `"auto"` (the session went idle and the composer was empty), while
 * `"manual"` means the human clicked the suggestion button. It selects the
 * prompt's `[none]` rule and, for `"auto"`, strips tool-summary lines before
 * prompt assembly — `auto` stays conservative, `manual` keeps tool summaries
 * for the human-reviewed card and may also abstain — and never changes the
 * response shape.
 *
 * Operational notes:
 *   - The request body is capped at 8192 bytes and drained when oversized, so
 *     an oversized body is never buffered.
 *   - The in-flight suggestion is cancelled when the client goes away. A
 *     `req` `close` event fires for NORMAL completed requests too, so it only
 *     aborts when the request is incomplete; a `res` close before the response
 *     is finished aborts as well. Both drive one AbortController.
 *   - No branch writes after `res.writableEnded`.
 *
 * Not a `@deepseek-ai/*` consumer: the web-server surface is consumed
 * structurally and the module never value-imports a host package.
 *
 * @module
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { createSubLogger } from "../../../../../logger.ts";
import type { CopilotDraftIntent } from "../copilot-intent.ts";
import type { CopilotSuggester } from "../copilot-suggest.ts";
import {
  ROLEBOX_ROUTE_PREFIX,
  isRecord,
} from "./web-route-contract.ts";
import {
  errorBody,
  handleRouteError,
  readJsonBody,
  removeListener,
  sendJson,
} from "./web-route-http.ts";

/** Exact path owned by this route under the composed `/rolebox` prefix. */
export const COPILOT_SUGGEST_ROUTE_PATH = `${ROLEBOX_ROUTE_PREFIX}/copilot/suggest`;

/** Fixed request-body cap for the suggestion route (8 KiB). */
export const COPILOT_SUGGEST_MAX_BODY_BYTES = 8192;

/** Stable error shape for every non-2xx JSON response. */
export interface CopilotSuggestErrorBody {
  ok: false;
  error: string;
}

/** Optional construction tuning. */
export interface DshCopilotSuggestRouteOptions {
  /** Request-body cap in bytes (default {@link COPILOT_SUGGEST_MAX_BODY_BYTES}). */
  maxBodyBytes?: number;
  /** Sub-logger name override (default `"dsh-copilot-suggest-route"`). */
  loggerName?: string;
}

/**
 * Route adapter for the composer draft suggestion endpoint.
 *
 * The handler is exposed directly as {@link handle} (for the composed
 * `/rolebox` registration and for tests) and {@link owns} lets the composition
 * point choose it without a second prefix registration.
 */
export class DshCopilotSuggestWebRoute {
  private readonly suggest: CopilotSuggester;
  private readonly maxBodyBytes: number;
  private readonly _log;

  /**
   * @param suggest - The bound suggestion function (`createCopilotSuggester`).
   * @param options - Optional body cap / logger name.
   */
  constructor(
    suggest: CopilotSuggester,
    options: DshCopilotSuggestRouteOptions = {},
  ) {
    this.suggest = suggest;
    this.maxBodyBytes = options.maxBodyBytes ?? COPILOT_SUGGEST_MAX_BODY_BYTES;
    this._log = createSubLogger(
      options.loggerName ?? "dsh-copilot-suggest-route",
    );
  }

  /**
   * True for the exact suggestion path, whatever the method. Used by the
   * composed `/rolebox` handler; never throws.
   *
   * The method is deliberately NOT part of the predicate: a non-POST request
   * on this known path must reach {@link handle} so its `405` branch answers,
   * instead of falling through to the role-switch delegate (which would
   * answer `404` for an unknown sub-path).
   */
  owns(req: IncomingMessage): boolean {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      return url.pathname === COPILOT_SUGGEST_ROUTE_PATH;
    } catch {
      return false;
    }
  }

  /**
   * Answer one owned request (or a 404 for a path this route does not serve).
   * Never rejects: every branch is guarded into a stable JSON error.
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const method = req.method ?? "GET";

      if (url.pathname !== COPILOT_SUGGEST_ROUTE_PATH) {
        return sendJson(res, 404, errorBody("Not found"));
      }
      if (method !== "POST") {
        return sendJson(res, 405, errorBody("Method not allowed"));
      }

      const body = await readJsonBody(req, this.maxBodyBytes);
      if (!body.ok) {
        // Client is gone; nothing can be written.
        if (body.aborted) return;
        return sendJson(res, body.status, errorBody(body.error));
      }
      const parsed = body.value;
      if (
        !isRecord(parsed) ||
        typeof parsed.session !== "string" ||
        parsed.session.trim().length === 0
      ) {
        return sendJson(res, 400, errorBody("Missing or invalid 'session' field"));
      }
      const sessionId = parsed.session;

      // `intent` is optional: absent means the automatic idle request. A
      // present value must be exactly one of the two known intents, so a typo
      // can never silently degrade a manual click to the conservative rule.
      const rawIntent = parsed.intent;
      if (
        rawIntent !== undefined &&
        rawIntent !== "auto" &&
        rawIntent !== "manual"
      ) {
        return sendJson(
          res,
          400,
          errorBody("Invalid 'intent' field; expected 'auto' or 'manual'"),
        );
      }
      const intent: CopilotDraftIntent = rawIntent === "manual" ? "manual" : "auto";

      const controller = new AbortController();
      const onRequestClose = (): void => {
        // `req` close ALSO fires after a normal, fully received request; only
        // an incomplete request means the client went away mid-request.
        if (!req.complete) controller.abort();
      };
      const onResponseClose = (): void => {
        if (!res.writableEnded) controller.abort();
      };
      req.on("close", onRequestClose);
      if (typeof res.on === "function") res.on("close", onResponseClose);

      try {
        const result = await this.suggest(
          sessionId,
          controller.signal,
          intent,
        );
        if (res.writableEnded) return;

        if (result.status === "unknown-session") {
          return sendJson(res, 404, errorBody("Unknown session"));
        }
        if (result.status === "disabled") {
          this._log.debug("Copilot draft suggestions disabled", {
            session: sessionId,
            reason: result.reason,
          });
          return sendJson(res, 200, {
            ok: true,
            status: "disabled",
            reason: result.reason,
          });
        }
        if (result.status === "none") {
          this._log.debug("Copilot draft suggestion found nothing", {
            session: sessionId,
            reason: result.reason,
          });
          return sendJson(res, 200, { ok: true, status: "none" });
        }
        return sendJson(res, 200, {
          ok: true,
          status: "suggested",
          text: result.text,
          model: result.model,
          ms: result.ms,
        });
      } finally {
        removeListener(req, "close", onRequestClose);
        removeListener(res, "close", onResponseClose);
      }
    } catch (err) {
      handleRouteError(res, this._log, "Copilot suggest route handler failed", err);
    }
  }
}
