import { describe, it, expect, afterEach, vi } from "vitest";
import { z } from "zod";
import { __configureHostPacing } from "../../src/web/http-utils.ts";
import type { CanonicalToolContext } from "../../src/platform/types.ts";
import { __configureSsrfResolverForTests } from "../../src/web/ssrf-guard.ts";

// The per-origin pacing gate defaults to a 1000 ms gap (plus jitter) between
// request starts to the same origin. This suite is offline and reuses the same
// mocked origins, so disable the gate; afterEach restores the disabled state.
__configureHostPacing({ minIntervalMs: 0, jitterMs: 0 });

function fetchDouble(
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return vi.fn(impl);
}

/**
 * Build `execute` arguments the way the platform does: every adapter parses raw
 * tool input through the tool's own zod schema before `execute` sees it
 * (`z.object(def.args)` in src/platform/adapters/{dsh,codex}/tool-factory.ts),
 * so `.default()` values are materialized in the object the tool receives.
 */
function toolArgs<T extends z.ZodRawShape>(
  shape: T,
  input: z.input<z.ZodObject<T>>,
): z.infer<z.ZodObject<T>> {
  return z.object(shape).parse(input);
}

/** Minimal `CanonicalToolContext` double — these tools never read the session. */
function ctx(): CanonicalToolContext {
  return {
    sessionID: "test-session",
    messageID: "test-message",
    agent: "test",
    directory: process.cwd(),
    worktree: process.cwd(),
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  __configureSsrfResolverForTests(null);
  __configureHostPacing({ minIntervalMs: 0, jitterMs: 0 });
});

// -----------------------------------------------------------------------
// Jina Reader success
// -----------------------------------------------------------------------

describe("page-read tool", () => {
  it("Jina Reader success: returns markdown from Jina", async () => {
    const jinaContent = "# Page Title\n\nThis is the page content.";

    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://r.jina.ai/")) {
        return Promise.resolve(new Response(jinaContent, {
          status: 200,
          headers: { "content-type": "text/markdown" },
        }));
      }
      return Promise.reject(new Error("unexpected URL: " + url));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/page",
    }), ctx());

    expect(result).toContain("# Page Title");
    expect(result).toContain("This is the page content.");
  });

  // -----------------------------------------------------------------------
  // SSRF guard blocks private/localhost URLs
  // -----------------------------------------------------------------------

  it("blocks private/localhost URLs via SSRF guard", async () => {
    globalThis.fetch = fetchDouble(() =>
      Promise.reject(new Error("fetch should not be called for blocked URLs")),
    );

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "http://localhost:8080/secret",
    }), ctx());

    expect(result).toContain("Error Reading Page");
    expect(result).toContain("localhost");
    expect(result).toContain("Blocked");
  });

  // -----------------------------------------------------------------------
  // Jina fallback to local fetch
  // -----------------------------------------------------------------------

  it("falls back to Jina only after the local fetch fails", async () => {
    const requested: string[] = [];
    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.startsWith("https://r.jina.ai/")) {
        return Promise.resolve(new Response("# Jina Saved\n\nRecovered remotely.", {
          status: 200,
          headers: { "content-type": "text/markdown" },
        }));
      }
      return Promise.resolve(new Response("upstream unavailable", { status: 500 }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/page",
    }), ctx());

    expect(result).toContain("Jina Saved");
    // Local read ran first; Jina was only the fallback.
    expect(requested[0]).toBe("https://example.com/page");
    const jinaIndex = requested.findIndex((u) => u.startsWith("https://r.jina.ai/"));
    expect(jinaIndex).toBeGreaterThan(0);
  });

  // -----------------------------------------------------------------------
  // Both fail
  // -----------------------------------------------------------------------

  it("returns error message when Jina and local fetch both fail",
    async () => {
      globalThis.fetch = fetchDouble(() =>
        Promise.resolve(new Response("error", { status: 500 })),
      );

      const { createPageReadTool } = await import("../../src/web/page-read.ts");
      const tool = createPageReadTool();
      const result = await tool.execute(toolArgs(tool.args, {
        url: "https://example.com/inaccessible",
      }), ctx());

      expect(result).toContain("Error Reading Page");
      expect(result).toContain("https://example.com/inaccessible");
      expect(result).toContain("All sources failed");
    },
    30000,
  );

  // -----------------------------------------------------------------------
  // Truncation
  // -----------------------------------------------------------------------

  it("truncates Jina response when it exceeds ~30KB", async () => {
    const largeContent = "x".repeat(35 * 1024);

    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://r.jina.ai/")) {
        return Promise.resolve(new Response(largeContent, {
          status: 200,
          headers: { "content-type": "text/markdown" },
        }));
      }
      return Promise.reject(new Error("unexpected"));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/large",
    }), ctx());

    expect(result).toContain("(truncated to 30KB)");
    // `execute` returns `ToolResult`; this path returns the text arm, and the
    // byte budget below is only meaningful for that arm.
    const text = typeof result === "string" ? result : result.output;
    expect(Buffer.byteLength(text, "utf-8")).toBeLessThan(31000);
  });

  it("reads locally before contacting Jina", async () => {
    const requested: string[] = [];
    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.startsWith("https://r.jina.ai/")) {
        return Promise.resolve(new Response("# Remote Copy", {
          status: 200,
          headers: { "content-type": "text/markdown" },
        }));
      }
      return Promise.resolve(new Response(
        "<html><body><article><h2>Fallback Article</h2><p>Recovered via local fetch.</p></article></body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      ));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/fallback",
    }), ctx());

    expect(result).toContain("Fallback Article");
    expect(result).toContain("Recovered via local fetch.");
    expect(result).toContain("> Source: https://example.com/fallback");
    // The local read answered on its own; the third-party reader was never contacted.
    expect(requested).toEqual(["https://example.com/fallback"]);
  });

  it("reports blocking when Jina errors and the local fetch is challenged", async () => {
    const challengeBody =
      '<html><head><title>Just a moment...</title></head><body>' +
      '<div id="cf-chl-opt">Enable JavaScript and cookies to continue</div></body></html>';

    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://r.jina.ai/")) {
        // Jina answers 200 with an error body: that is a failure, not content.
        return Promise.resolve(new Response("Warning: Target URL returned error 403", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }));
      }
      return Promise.resolve(new Response(challengeBody, {
        status: 403,
        headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
      }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, { url: "https://example.com/protected" }), ctx());

    expect(result).toContain("Error Reading Page");
    expect(result).toContain("https://example.com/protected");
    expect(result).toContain("All sources failed");
    expect(result).toContain("blocking");
    // Neither the Jina error text nor the challenge page may be the answer.
    expect(result).not.toContain("Warning: Target URL returned error");
    expect(result).not.toContain("cf-chl-opt");
  });

  it("returns a long legitimate page instead of calling its interstitial phrase a block", async () => {
    // The phrase is inside the inspected head, but the page is far larger than
    // the advisory marker scan may judge, so the local fetch must answer.
    const article =
      "<html><body><main><h1>Bot detection explained</h1>" +
      "<p>Some pages ask: verify you are human.</p>" +
      `<p>${"Ordinary article text. ".repeat(2000)}</p></main></body></html>`;

    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://r.jina.ai/")) {
        // Jina answers 200 with an error body: fail fast to the local fetch.
        return Promise.resolve(new Response("Warning: Target URL returned error 403", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }));
      }
      return Promise.resolve(new Response(article, {
        status: 200,
        headers: { "content-type": "text/html" },
      }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, { url: "https://example.com/article" }), ctx());

    expect(result).toContain("Bot detection explained");
    expect(result).not.toContain("All sources failed");
  });
});


// -----------------------------------------------------------------------
// H1: security refusals are terminal for the tool and every engine
// -----------------------------------------------------------------------

function publicDns(): void {
  __configureSsrfResolverForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
}

describe("page-read security refusal is terminal", () => {
  it("blocks a hostname that resolves private before Jina or local fetch", async () => {
    __configureSsrfResolverForTests(async () => [{ address: "192.168.1.5", family: 4 }]);
    let calls = 0;
    globalThis.fetch = fetchDouble(() => {
      calls++;
      return Promise.resolve(new Response("unexpected", { status: 200 }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://internal.example.test/page",
      engine: "browser",
    }), ctx());

    expect(typeof result).toBe("string");
    expect(result as string).toContain("Blocked");
    expect(calls).toBe(0);
  });

  it("treats a Jina security refusal as terminal (no further fallback)", async () => {
    __configureSsrfResolverForTests(async (hostname) =>
      hostname === "r.jina.ai"
        ? [{ address: "fd00::1", family: 6 }]
        : [{ address: "93.184.216.34", family: 4 }],
    );
    const requested: string[] = [];
    globalThis.fetch = fetchDouble((input: string | URL | Request) => {
      requested.push(String(input));
      return Promise.resolve(new Response("local unavailable", { status: 500 }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/page",
    }), ctx());

    expect(typeof result).toBe("string");
    expect(result as string).toContain("Blocked");
    // Only the local attempt happened: the Jina preflight refusal is terminal.
    expect(requested).toEqual(["https://example.com/page"]);
  });

  it("blocks a local-fetch redirect to a private address without requesting it", async () => {
    publicDns();
    const calls: string[] = [];
    globalThis.fetch = fetchDouble((input) => {
      const url = String(input);
      calls.push(url);
      return Promise.resolve(new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/page",
    }), ctx());

    expect(typeof result).toBe("string");
    expect(result as string).toContain("Blocked");
    expect(result as string).toContain("redirect target");
    // A security refusal is terminal: no Jina fallback and no redirect target request.
    expect(calls).toEqual(["https://example.com/page"]);
    expect(calls.some((url) => url.includes("169.254.169.254"))).toBe(false);
  });
});


// -----------------------------------------------------------------------
// M8: output byte budget on both content paths
// -----------------------------------------------------------------------

describe("page-read output byte budget", () => {
  it("keeps a large Jina response within 30 KiB including the marker", async () => {
    publicDns();
    const huge = "中文段落😀".repeat(12_000);
    globalThis.fetch = fetchDouble((input) => {
      if (String(input).startsWith("https://r.jina.ai/")) {
        return Promise.resolve(new Response(huge, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }));
      }
      return Promise.reject(new Error("unexpected URL"));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/huge",
    }), ctx());

    const text = result as string;
    expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(30 * 1024);
    expect(text).toContain("(truncated to 30KB)");
    expect(text.includes("\uFFFD")).toBe(false);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text))).not.toThrow();
  });

  it("keeps a large local HTML fallback within 30 KiB", async () => {
    publicDns();
    const hugeHtml = `<html><body><main><p>${"中文段落😀".repeat(12_000)}</p></main></body></html>`;
    globalThis.fetch = fetchDouble((input) => {
      if (String(input).startsWith("https://r.jina.ai/")) {
        return Promise.resolve(new Response("Warning: Target URL returned error 403", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }));
      }
      return Promise.resolve(new Response(hugeHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/huge-html",
    }), ctx());

    const text = result as string;
    expect(Buffer.byteLength(text, "utf-8")).toBeLessThanOrEqual(30 * 1024);
    expect(text).toContain("(truncated to 30KB)");
    expect(text).toContain("> Source: https://example.com/huge-html");
    expect(text.includes("\uFFFD")).toBe(false);
  });
});


// -----------------------------------------------------------------------
// IT-15: third-party forwarding / credential protection / disclosure
// -----------------------------------------------------------------------

describe("page-read third-party disclosure", () => {
  it("never sends a credential-bearing target URL to Jina", async () => {
    publicDns();
    const requested: string[] = [];
    globalThis.fetch = fetchDouble((input) => {
      const url = String(input);
      requested.push(url);
      return Promise.resolve(new Response("local unavailable", { status: 500 }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    const result = await tool.execute(toolArgs(tool.args, {
      url: "https://user:pass@example.com/private?access_token=SECRET123",
    }), ctx());

    expect(result).toContain("Error Reading Page");
    expect(result).toContain("Jina Reader was skipped because the URL contains credentials");
    expect(requested.some((url) => url.startsWith("https://r.jina.ai/"))).toBe(false);
    expect(requested.some((url) => url.includes("r.jina.ai"))).toBe(false);
  });

  it("never sends a query-token URL to Jina", async () => {
    publicDns();
    const requested: string[] = [];
    globalThis.fetch = fetchDouble((input) => {
      const url = String(input);
      requested.push(url);
      return Promise.resolve(new Response("local unavailable", { status: 500 }));
    });

    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const tool = createPageReadTool();
    await tool.execute(toolArgs(tool.args, {
      url: "https://example.com/file?api_key=SECRET123&x-amz-signature=SIG",
    }), ctx());

    expect(requested.some((url) => url.includes("r.jina.ai"))).toBe(false);
  });

  it("documents the local-first order and Jina third-party disclosure in the tool description", async () => {
    const { createPageReadTool } = await import("../../src/web/page-read.ts");
    const description = createPageReadTool().description;
    expect(description).toMatch(/reads locally first/i);
    expect(description).toContain("r.jina.ai");
    expect(description).toMatch(/third-party/i);
    expect(description).toMatch(/credentials/i);
  });
});
