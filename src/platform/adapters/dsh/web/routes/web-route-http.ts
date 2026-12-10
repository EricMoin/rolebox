/**
 * Shared HTTP helpers for the dsh web routes.
 *
 * The role-switch, monitor, logs and copilot routes are structural adapters
 * over the same host `ServerResponse`; keeping response headers, body caps,
 * writable-response guards and record guards in one module prevents the four
 * copies from drifting.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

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

/** Structural record guard. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One body-read result; `aborted` means the client left before `end`. */
export interface ReadBodyResult {
  text: string;
  tooLarge: boolean;
  aborted: boolean;
}

/**
 * Read a request body up to `maxBytes`. Oversized bodies are drained and
 * discarded (never buffered). A premature client close resolves as `aborted`
 * so the caller can stop without writing.
 */
export function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<ReadBodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    let settled = false;

    const settle = (aborted: boolean): void => {
      if (settled) return;
      settled = true;
      resolve({
        text: tooLarge ? "" : Buffer.concat(chunks).toString("utf8"),
        tooLarge,
        aborted,
      });
    };

    req.on("data", (chunk: Buffer) => {
      if (settled || tooLarge) return; // keep draining, discard
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(false));
    req.on("error", () => settle(true));
    req.on("close", () => {
      if (!req.complete) settle(true);
    });
  });
}

/** Remove a listener when the emitter exposes the modern API. */
export function removeListener(
  req: IncomingMessage,
  event: string,
  listener: () => void,
): void {
  if (typeof req.off === "function") {
    req.off(event, listener);
  } else if (typeof req.removeListener === "function") {
    req.removeListener(event, listener);
  }
}
