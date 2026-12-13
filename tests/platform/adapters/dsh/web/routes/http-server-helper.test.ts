import { describe, expect, it } from "vitest";
import { Agent, request } from "node:http";
import { serve } from "../../../../../helpers/http-server.ts";

describe("shared http-server test helper", () => {
  it("forwards request method, headers and body into the Fetch Request", async () => {
    const seen: {
      method?: string;
      pathname?: string;
      header?: string | null;
      contentType?: string | null;
      body?: string;
    } = {};
    const server = await serve(async (incoming) => {
      const url = new URL(incoming.url);
      seen.method = incoming.method;
      seen.pathname = url.pathname + url.search;
      seen.header = incoming.headers.get("x-client");
      seen.contentType = incoming.headers.get("content-type");
      seen.body = await incoming.text();
      return new Response(JSON.stringify({ echo: seen.body }), {
        status: 201,
        headers: { "content-type": "application/json", "x-server": "fixture" },
      });
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/echo?x=1`, {
        method: "POST",
        headers: { "content-type": "text/plain", "x-client": "abc-123" },
        body: "hello=world",
      });
      expect(response.status).toBe(201);
      expect(response.headers.get("x-server")).toBe("fixture");
      expect(await response.json()).toEqual({ echo: "hello=world" });
      expect(seen).toEqual({
        method: "POST",
        pathname: "/echo?x=1",
        header: "abc-123",
        contentType: "text/plain",
        body: "hello=world",
      });
    } finally {
      await server.stop(true);
    }
  });

  it("stops promptly with an idle keep-alive connection open", async () => {
    const server = await serve(() => new Response("ok"));
    const agent = new Agent({ keepAlive: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port: server.port,
            path: "/",
            agent,
            headers: { connection: "keep-alive" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve());
          },
        );
        req.on("error", reject);
        req.end();
      });

      const started = Date.now();
      await server.stop();
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      agent.destroy();
    }
  });

  it("force-stops an in-flight request connection", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const server = await serve(async () => {
      markStarted!();
      await gate;
      return new Response("late");
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = fetch(`http://127.0.0.1:${server.port}/slow`).catch(() => null);
      await started;
      // Force stop tears down the open connection instead of waiting for the
      // held handler; the raw fetch response promise is allowed to reject.
      await expect(
        Promise.race([
          server.stop(true),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("stop hung")), 1_000);
          }),
        ]),
      ).resolves.toBeUndefined();
      release!();
      await response;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      release!();
      await server.stop(true).catch(() => {});
    }
  });
});
