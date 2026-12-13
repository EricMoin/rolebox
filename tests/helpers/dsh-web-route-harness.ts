/**
 * Shared structural HTTP route fixture for the dsh web route tests.
 *
 * The logs / monitor / role-switch / copilot route tests all drive their
 * adapters against a fake host registrar and mock IncomingMessage /
 * ServerResponse doubles instead of binding a real `node:http` server. This
 * module owns those doubles, the invoke/json helpers and the registrar fake.
 *
 * @module
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  DshWebRouteLike,
  DshWebServerRouteRegistrar,
} from "../../src/platform/adapters/dsh/web/routes/web-role-switch-route.ts";

type RequestListener = (chunk?: unknown) => void;

/** Minimal IncomingMessage double: url/method + data/end/error/close events. */
export class MockReq {
  url: string;
  method: string;
  headers: Record<string, string | string[] | undefined> = {};
  complete = false;
  private readonly listeners = new Map<string, RequestListener[]>();

  constructor(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  on(event: string, cb: RequestListener): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(cb);
    this.listeners.set(event, arr);
    return this;
  }

  off(event: string, cb: RequestListener): this {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((candidate) => candidate !== cb),
    );
    return this;
  }

  /** Emit a body chunk to registered `data` listeners. */
  push(chunk: string | Buffer): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (const cb of this.listeners.get("data") ?? []) cb(buf);
  }

  /** Emit `end` as a normally completed request. */
  finish(): void {
    this.complete = true;
    for (const cb of this.listeners.get("end") ?? []) cb();
  }

  /** Emit `close` as a client that went away mid-request. */
  disconnect(): void {
    this.complete = false;
    for (const cb of this.listeners.get("close") ?? []) cb();
  }
}

/** Minimal ServerResponse double: records status/headers/body. */
export class MockRes {
  statusCode = 0;
  headers: Record<string, string> = {};
  body = "";
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  private readonly eventListeners = new Map<string, Array<() => void>>();

  on(event: string, cb: () => void): this {
    const arr = this.eventListeners.get(event) ?? [];
    arr.push(cb);
    this.eventListeners.set(event, arr);
    return this;
  }

  off(event: string, cb: () => void): this {
    this.eventListeners.set(
      event,
      (this.eventListeners.get(event) ?? []).filter((candidate) => candidate !== cb),
    );
    return this;
  }

  writeHead(status: number, headers: Record<string, string>): this {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  end(text = ""): this {
    this.body = text;
    this.writableEnded = true;
    return this;
  }
}

/** Result captured from one invoked route handler. */
export interface MockHttpResult {
  status: number;
  headers: Record<string, string>;
  text: string;
}

/** Invoke a route handler with a mock req/res and await completion. */
export async function invoke(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  method: string,
  path: string,
  body?: string,
): Promise<MockHttpResult> {
  const req = new MockReq(method, path);
  const res = new MockRes();
  const pending = handler(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
  );
  if (body !== undefined) req.push(body);
  req.finish();
  if (pending) await pending;
  return { status: res.statusCode, headers: res.headers, text: res.body };
}

/** Parse a JSON response body, or fail loudly if it isn't JSON. */
export function json<T = unknown>(result: { text: string }): T {
  return JSON.parse(result.text) as T;
}

/** Fake registrar double — captures registered routes, returns disposers. */
export function createFakeWebServer(): {
  webServer: DshWebServerRouteRegistrar;
  registered: DshWebRouteLike[];
} {
  const registered: DshWebRouteLike[] = [];
  const webServer: DshWebServerRouteRegistrar = {
    register(route: DshWebRouteLike): () => void {
      registered.push(route);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const idx = registered.indexOf(route);
        if (idx >= 0) registered.splice(idx, 1);
      };
    },
  };
  return { webServer, registered };
}
