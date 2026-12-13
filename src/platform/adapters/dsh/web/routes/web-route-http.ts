/**
 * Shared HTTP helpers for the dsh web routes.
 *
 * The role-switch, monitor, logs and copilot routes are structural adapters
 * over the same host `ServerResponse`; keeping response headers, body caps,
 * body/route-failure handling and listener cleanup in one module prevents the
 * four copies from drifting. Structural route types and the shared prefix live
 * in `web-route-contract.ts`.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { formatError, type Logger } from "../../../../../logger.ts";

/** Stable error body for every non-2xx route response. */
export function errorBody(message: string): { ok: false; error: string } {
  return { ok: false, error: message };
}

/** Send a JSON response unless the response is already finished/destroyed. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  options: { noStore?: boolean } = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...(options.noStore === true ? { "Cache-Control": "no-store" } : {}),
  });
  res.end(text);
}

/**
 * Log an unexpected route failure and answer with the stable error contract.
 * A partially written response is ended instead of rewritten.
 */
export function handleRouteError(
  res: ServerResponse,
  log: Pick<Logger, "error">,
  message: string,
  err: unknown,
): void {
  log.error(message, { error: formatError(err) });
  if (!res.headersSent) {
    sendJson(res, 500, errorBody("Internal server error"));
    return;
  }
  if (!res.writableEnded) res.end();
}

/** One body-read result; `aborted` means the client left before `end`. */
export interface ReadBodyResult {
  text: string;
  tooLarge: boolean;
  aborted: boolean;
}

/** One JSON body-read outcome: the parsed value or a standard abort/4xx answer. */
export type ReadJsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; status: 400 | 413; error: string };

/**
 * Read a request body up to `maxBytes`. Oversized bodies are drained and
 * discarded (never buffered). A premature client close resolves as `aborted`
 * so the caller can stop without writing. All request listeners are removed
 * once the result settles.
 */
export function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<ReadBodyResult> {
  return new Promise((resolve) => {
    // The request may already be over before this helper attaches listeners.
    // In that state no event will ever fire, so answer from the terminal flags
    // instead of leaving the route hanging. An already-ended readable side is
    // a normal end (empty remainder); a destroyed request that never ended is
    // an abort. A COMPLETE message whose readable side has not ended yet still
    // holds its buffered body and keeps the normal listener path.
    if (req.readableEnded === true) {
      resolve({ text: "", tooLarge: false, aborted: false });
      return;
    }
    if (req.destroyed === true) {
      resolve({ text: "", tooLarge: false, aborted: true });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;

    function onData(chunk: Buffer): void {
      if (settled || tooLarge) return; // keep draining, discard
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    }
    function onEnd(): void {
      settle(false);
    }
    function onError(): void {
      settle(true);
    }
    function onClose(): void {
      if (!req.complete) settle(true);
    }
    function cleanup(): void {
      removeListener(req, "data", onData);
      removeListener(req, "end", onEnd);
      removeListener(req, "error", onError);
      removeListener(req, "close", onClose);
    }
    function settle(aborted: boolean): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        text: tooLarge ? "" : Buffer.concat(chunks).toString("utf8"),
        tooLarge,
        aborted,
      });
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

/** Read and parse a JSON request body with the shared route 4xx contract. */
export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<ReadJsonBodyResult> {
  const body = await readRequestBody(req, maxBytes);
  if (body.aborted) return { ok: false, aborted: true };
  if (body.tooLarge) {
    return {
      ok: false,
      aborted: false,
      status: 413,
      error: "Request body too large",
    };
  }
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return {
      ok: false,
      aborted: false,
      status: 400,
      error: "Invalid JSON body",
    };
  }
}

/**
 * Structural emitter surface for listener cleanup: Node's modern `off` with a
 * fallback to the legacy `removeListener` spelling.
 */
export interface ListenerEmitter {
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

/** Remove a listener when the emitter exposes either supported API. */
export function removeListener(
  emitter: ListenerEmitter,
  event: string,
  listener: (...args: any[]) => void,
): void {
  if (typeof emitter.off === "function") {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener);
  }
}
