import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * IT-01: browser fetch backends must enforce the SSRF guard on every request
 * and redirect, not only on the initial URL. The fake browser modules simulate
 * a public page that answers 302 with a loopback Location: the route guard must
 * abort that navigation, while the old one-up-front validation followed it.
 *
 * IT-10: browser content reads are capped before Markdown conversion.
 */

const PUBLIC_IP = "93.184.216.34";

afterEach(() => {
  vi.doUnmock("playwright");
  vi.doUnmock("crawlee");
  vi.doUnmock("../../src/web/html-to-markdown.ts");
  vi.resetModules();
});

async function configurePublicDns(): Promise<void> {
  const ssrf = await import("../../src/web/ssrf-guard.ts");
  ssrf.__configureSsrfResolverForTests(async (hostname) => [
    hostname === "public.example.test"
      ? { address: PUBLIC_IP, family: 4 }
      : { address: "127.0.0.1", family: 4 },
  ]);
}

interface FakeRouteAction {
  url: string;
  continued: boolean;
  aborted: boolean;
  abortCode?: string;
}

function createRouteHarness() {
  let handler: ((route: unknown) => Promise<void> | void) | null = null;
  let pattern: string | null = null;
  const actions: FakeRouteAction[] = [];

  return {
    install: async (routePattern: string, routeHandler: (route: unknown) => Promise<void> | void) => {
      pattern = routePattern;
      handler = routeHandler;
    },
    get pattern() {
      return pattern;
    },
    actions,
    async dispatch(url: string, isNavigation = true): Promise<boolean> {
      const action: FakeRouteAction = { url, continued: false, aborted: false };
      actions.push(action);
      if (handler === null) return true;
      const route = {
        request: () => ({
          url: () => url,
          isNavigationRequest: () => isNavigation,
        }),
        continue: async () => {
          action.continued = true;
        },
        abort: async (code?: string) => {
          action.aborted = true;
          action.abortCode = code;
        },
      };
      await handler(route);
      return action.continued;
    },
  };
}

function createFakePlaywright(config: {
  redirects?: Record<string, string>;
  body?: string;
  hugeBodyLength?: number;
}) {
  const harness = createRouteHarness();
  const launches: unknown[] = [];
  let closedBrowser = false;
  const page = {
    addInitScript: async () => {},
    goto: async (url: string) => {
      let current = url;
      for (let hop = 0; hop < 6; hop++) {
        const allowed = await harness.dispatch(current, true);
        if (!allowed) throw new Error("page.goto: net::ERR_FAILED");
        const next = config.redirects?.[current];
        if (next === undefined) return;
        current = next;
      }
      throw new Error("too many redirects");
    },
    waitForLoadState: async () => {},
    content: async () => {
      if (config.hugeBodyLength !== undefined) {
        return `<html><body><p>${"A".repeat(config.hugeBodyLength)}</p></body></html>`;
      }
      return config.body ?? "<html><body><p>public content</p></body></html>";
    },
    $: async () => null,
    close: async () => {},
  };
  const context = {
    route: harness.install,
    newPage: async () => page,
    close: async () => {},
  };
  const browser = {
    newContext: async () => context,
    close: async () => {
      closedBrowser = true;
    },
  };
  const chromium = {
    launch: async (options: unknown) => {
      launches.push(options);
      return browser;
    },
  };
  return {
    module: { chromium },
    harness,
    launches,
    isClosed: () => closedBrowser,
  };
}

async function loadPlaywrightBackend(playwrightModule: Record<string, unknown>, htmlMarkdownMock?: {
  onHtml?: (html: string) => void;
}) {
  vi.resetModules();
  vi.doMock("playwright", () => playwrightModule);
  if (htmlMarkdownMock !== undefined) {
    vi.doMock("../../src/web/html-to-markdown.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/web/html-to-markdown.ts")>();
      return {
        ...actual,
        convertHtmlToMarkdown: (html: string, url?: string) => {
          htmlMarkdownMock.onHtml?.(html);
          return actual.convertHtmlToMarkdown(html, url);
        },
      };
    });
  }
  await configurePublicDns();
  const backend = await import("../../src/web/playwright-backend.ts");
  const htmlMarkdown = await import("../../src/web/html-to-markdown.ts");
  return { ...backend, MAX_BROWSER_CONTENT_BYTES: htmlMarkdown.MAX_BROWSER_CONTENT_BYTES };
}

describe("IT-01 Playwright request guard", () => {
  it("aborts a 302 navigation to 127.0.0.1 instead of reading the internal body", async () => {
    const secret = "ROLEBOX_INTERNAL_SECRET_8f3a";
    const fake = createFakePlaywright({
      redirects: { "https://public.example.test/start": "http://127.0.0.1:8080/secret" },
      body: `<html><body><p>${secret}</p></body></html>`,
    });
    const { fetchWithPlaywright } = await loadPlaywrightBackend(fake.module);

    await expect(
      fetchWithPlaywright("https://public.example.test/start", { timeout: 1000 }),
    ).rejects.toMatchObject({ name: "WebRequestSecurityError", code: "blocked-url" });

    expect(fake.harness.pattern).toBe("**/*");
    const loopbackAction = fake.harness.actions.find((action) => action.url.includes("127.0.0.1"));
    expect(loopbackAction).toBeDefined();
    expect(loopbackAction?.continued).toBe(false);
    expect(loopbackAction?.aborted).toBe(true);
    expect(loopbackAction?.abortCode).toBe("blockedbyclient");
    expect(fake.isClosed()).toBe(true);
  });

  it("refuses a blocked initial URL before launching the browser", async () => {
    const fake = createFakePlaywright({ body: "<html><body>internal</body></html>" });
    const { fetchWithPlaywright } = await loadPlaywrightBackend(fake.module);

    await expect(
      fetchWithPlaywright("http://127.0.0.1:9/secret", { timeout: 1000 }),
    ).rejects.toMatchObject({ name: "WebRequestSecurityError", code: "blocked-url" });
    expect(fake.launches).toHaveLength(0);
  });

  it("renders a normal public page through the guarded request path", async () => {
    const fake = createFakePlaywright({ body: "<html><body><main><p>Hello public</p></main></body></html>" });
    const { fetchWithPlaywright } = await loadPlaywrightBackend(fake.module);

    const markdown = await fetchWithPlaywright("https://public.example.test/start", { timeout: 1000 });
    expect(markdown).toContain("Hello public");
    expect(fake.harness.actions[0]).toMatchObject({ url: "https://public.example.test/start", continued: true });
  });
});

function createFakeCrawlee(config: {
  redirects?: Record<string, string>;
  body?: string;
  hugeBodyLength?: number;
}) {
  const harness = createRouteHarness();
  const routerHandlers: Array<(context: unknown) => unknown> = [];
  const crawlerInstances: Array<{ options: unknown; runs: unknown[] }> = [];

  const router = {
    addDefaultHandler(handler: (context: unknown) => unknown) {
      routerHandlers.push(handler);
    },
  };

  class FakePlaywrightCrawler {
    private readonly options: {
      requestHandler?: unknown;
      preNavigationHooks?: Array<(context: { page: unknown; request: { url: string } }) => Promise<void> | void>;
    };
    private readonly runs: unknown[] = [];

    constructor(options: {
      requestHandler?: unknown;
      preNavigationHooks?: Array<(context: { page: unknown; request: { url: string } }) => Promise<void> | void>;
    }) {
      this.options = options;
      crawlerInstances.push({ options, runs: this.runs });
    }

    async run(requests: Array<string | { url: string }>): Promise<void> {
      this.runs.push(requests);
      const first = requests[0];
      const startUrl = typeof first === "string" ? first : first?.url ?? "";
      let finalUrl = "";
      const page = {
        $: async () => null,
        content: async () => {
          if (config.hugeBodyLength !== undefined) {
            return `<html><body><p>${"A".repeat(config.hugeBodyLength)}</p></body></html>`;
          }
          return config.body ?? "<html><body><p>public content</p></body></html>";
        },
        url: () => finalUrl || startUrl,
        route: harness.install,
      };
      for (const hook of this.options.preNavigationHooks ?? []) {
        await hook({ page, request: { url: startUrl } });
      }
      let current = startUrl;
      for (let hop = 0; hop < 6; hop++) {
        const allowed = await harness.dispatch(current, true);
        if (!allowed) throw new Error("net::ERR_FAILED");
        const next = config.redirects?.[current];
        if (next === undefined) {
          finalUrl = current;
          break;
        }
        current = next;
      }
      page.url = () => finalUrl || current;
      const handler = routerHandlers[0];
      if (handler !== undefined) await handler({ page });
    }
  }

  return {
    module: {
      PlaywrightCrawler: FakePlaywrightCrawler,
      createPlaywrightRouter: () => router,
    },
    harness,
    crawlerInstances,
  };
}

async function loadCrawleeBackend(crawleeModule: Record<string, unknown>, htmlMarkdownMock?: {
  onHtml?: (html: string) => void;
}) {
  vi.resetModules();
  vi.doMock("crawlee", () => crawleeModule);
  if (htmlMarkdownMock !== undefined) {
    vi.doMock("../../src/web/html-to-markdown.ts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/web/html-to-markdown.ts")>();
      return {
        ...actual,
        convertHtmlToMarkdown: (html: string, url?: string) => {
          htmlMarkdownMock.onHtml?.(html);
          return actual.convertHtmlToMarkdown(html, url);
        },
      };
    });
  }
  await configurePublicDns();
  const backend = await import("../../src/web/crawlee-backend.ts");
  const htmlMarkdown = await import("../../src/web/html-to-markdown.ts");
  return { ...backend, MAX_BROWSER_CONTENT_BYTES: htmlMarkdown.MAX_BROWSER_CONTENT_BYTES };
}

describe("IT-01 Crawlee request guard", () => {
  it("aborts a 302 navigation to 127.0.0.1 instead of reading the internal body", async () => {
    const secret = "ROLEBOX_INTERNAL_SECRET_8f3a";
    const fake = createFakeCrawlee({
      redirects: { "https://public.example.test/start": "http://127.0.0.1:8080/secret" },
      body: `<html><body><p>${secret}</p></body></html>`,
    });
    const { fetchWithCrawlee } = await loadCrawleeBackend(fake.module);

    await expect(
      fetchWithCrawlee("https://public.example.test/start"),
    ).rejects.toMatchObject({ name: "WebRequestSecurityError", code: "blocked-url" });

    expect(fake.harness.pattern).toBe("**/*");
    const loopbackAction = fake.harness.actions.find((action) => action.url.includes("127.0.0.1"));
    expect(loopbackAction?.aborted).toBe(true);
    expect(loopbackAction?.continued).toBe(false);
  });

  it("refuses a blocked initial URL without constructing a crawler", async () => {
    const fake = createFakeCrawlee({ body: "<html><body>internal</body></html>" });
    const { fetchWithCrawlee } = await loadCrawleeBackend(fake.module);

    await expect(fetchWithCrawlee("http://127.0.0.1:9/secret")).rejects.toMatchObject({
      name: "WebRequestSecurityError",
      code: "blocked-url",
    });
    expect(fake.crawlerInstances).toHaveLength(0);
  });

  it("renders a normal public page through the guarded request path", async () => {
    const fake = createFakeCrawlee({ body: "<html><body><main><p>Hello public</p></main></body></html>" });
    const { fetchWithCrawlee } = await loadCrawleeBackend(fake.module);

    const markdown = await fetchWithCrawlee("https://public.example.test/start");
    expect(markdown).toContain("Hello public");
    expect(fake.harness.actions[0]).toMatchObject({ url: "https://public.example.test/start", continued: true });
  });
});

describe("IT-10 browser content cap", () => {
  it("caps Playwright content before Markdown conversion", async () => {
    const fake = createFakePlaywright({ hugeBodyLength: 3 * 1024 * 1024 });
    let seenHtmlLength = Number.POSITIVE_INFINITY;
    const { fetchWithPlaywright, MAX_BROWSER_CONTENT_BYTES } = await loadPlaywrightBackend(fake.module, {
      onHtml: (html) => {
        seenHtmlLength = html.length;
      },
    });

    const markdown = await fetchWithPlaywright("https://public.example.test/start", { timeout: 1000 });
    expect(typeof markdown).toBe("string");
    expect(seenHtmlLength).toBeLessThanOrEqual(MAX_BROWSER_CONTENT_BYTES);
    expect(Buffer.byteLength(markdown ?? "", "utf8")).toBeLessThanOrEqual(30 * 1024);
  });

  it("caps Crawlee content before Markdown conversion", async () => {
    const fake = createFakeCrawlee({ hugeBodyLength: 3 * 1024 * 1024 });
    let seenHtmlLength = Number.POSITIVE_INFINITY;
    const { fetchWithCrawlee, MAX_BROWSER_CONTENT_BYTES } = await loadCrawleeBackend(fake.module, {
      onHtml: (html) => {
        seenHtmlLength = html.length;
      },
    });

    const markdown = await fetchWithCrawlee("https://public.example.test/start");
    expect(typeof markdown).toBe("string");
    expect(seenHtmlLength).toBeLessThanOrEqual(MAX_BROWSER_CONTENT_BYTES);
    expect(Buffer.byteLength(markdown ?? "", "utf8")).toBeLessThanOrEqual(30 * 1024);
  });
});
