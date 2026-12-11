import { TokenBucket, fetchWithRetry } from "./http-utils.ts";
import { decodeText, readBodyCapped } from "./response-body.ts";
import { isJinaErrorBody } from "./bot-detection.ts";
import { WebRequestSecurityError } from "./ssrf-guard.ts";
import { hasUrlCredentials } from "../log/redact.ts";

/**
 * Shared Jina access: one anonymous rate-limit bucket for every tool and the
 * single Jina Reader request pipeline used by web_fetch and web_read.
 */

/** Anonymous Jina quota shared by Reader (`r.jina.ai`) and Search (`s.jina.ai`). */
export const jinaBucket = new TokenBucket(15);

/** Wait for one shared Jina slot. */
export function acquireJinaSlot(): Promise<void> {
  return jinaBucket.acquire();
}

export interface JinaReaderOptions {
  targetUrl: string;
  timeoutSec: number;
  maxRetries: number;
  baseDelayMs: number;
  selector?: string;
  engine?: "browser";
}

export type JinaReaderResult =
  | { ok: true; text: string; status: number; charset: string }
  | { ok: false; kind: "request-failed" | "error-body"; message: string };

/**
 * Fetch `targetUrl` through Jina Reader with the shared bucket and bounded
 * retries. Security errors raised by the HTTP primitive propagate so callers
 * can terminate instead of falling back to another engine.
 */
export async function fetchJinaReader(options: JinaReaderOptions): Promise<JinaReaderResult> {
  // Never forward a credentialed target URL to the third-party reader.
  if (hasUrlCredentials(options.targetUrl)) {
    return {
      ok: false,
      kind: "request-failed",
      message: "Jina Reader refused: target URL contains credentials",
    };
  }
  try {
    await acquireJinaSlot();

    const headers: Record<string, string> = {
      Accept: "text/markdown",
      "X-Timeout": String(options.timeoutSec),
    };
    if (options.engine === "browser") headers["X-Engine"] = "browser";
    if (options.selector) headers["X-Target-Selector"] = options.selector;

    const jinaUrl = `https://r.jina.ai/${options.targetUrl}`;
    const response = await fetchWithRetry(
      jinaUrl,
      { headers },
      options.maxRetries,
      options.baseDelayMs,
      options.timeoutSec * 1000,
    );

    const { bytes, truncated } = await readBodyCapped(response);
    if (truncated) {
      return { ok: false, kind: "request-failed", message: "Jina Reader response exceeded the size limit" };
    }
    const { text, charset } = decodeText(bytes, response.headers.get("content-type"));

    if (isJinaErrorBody(text)) {
      return { ok: false, kind: "error-body", message: "Jina Reader returned an error body" };
    }
    return { ok: true, text, status: response.status, charset };
  } catch (error) {
    if (error instanceof WebRequestSecurityError) throw error;
    return {
      ok: false,
      kind: "request-failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
