import { z } from "zod";
import { defineTool } from "../platform/ports/tool-factory.ts";
import { createSubLogger } from "../logger.ts";
import { fetchWithTimeout, buildBrowserHeaders, WebRequestSecurityError } from "./http-utils.ts";
import { detectBlockSignal } from "./bot-detection.ts";
import { decodeText, readBodyCapped } from "./response-body.ts";
import { convertHtmlToMarkdown } from "./html-to-markdown.ts";
import { detectBrowserCapabilities } from "./browser-detect.ts";
import { validateUrl, validateResolvedUrl } from "./ssrf-guard.ts";
import { fetchJinaReader } from "./jina.ts";
import { truncateByBytes } from "./text-truncate.ts";
import { fetchWithPlaywright } from "./playwright-backend.ts";
import { fetchWithCrawlee } from "./crawlee-backend.ts";
import { hasUrlCredentials } from "../log/redact.ts";

const log = createSubLogger("web:read");

const MAX_OUTPUT_BYTES = 30 * 1024;

/** How many leading body characters are inspected for an interstitial. */
const BLOCK_INSPECT_CHARS = 8192;

/**
 * Mutable slot the local fetch fills in when it sees a bot-protection block,
 * so the caller's final error can say the site refused automated access. The
 * reason already names the provider, so that is the only thing carried.
 */
interface BlockContext {
  reason: string | null;
}

/**
 * Factory function to create the web_read tool.
 * Reads a URL and converts it to clean LLM-friendly Markdown.
 * Primary backend: local fetch (static or browser) with Cheerio/Turndown.
 * Fallback: Jina Reader (r.jina.ai) for credential-free URLs only.
 */
export function createPageReadTool() {
  return defineTool({
    description:
      "Fetch a URL and convert its content to clean, LLM-friendly Markdown. " +
      "Reads locally first (static fetch; 'browser' renders JS-heavy pages with a local browser). " +
      "If local reading fails and the URL carries no credentials, falls back to Jina Reader " +
      "(r.jina.ai), which forwards the target URL to that third-party service; URLs containing " +
      "userinfo or credential query parameters are never sent to Jina. " +
      "No API key required. Supports JS-rendered pages via 'browser' engine. " +
      "Use CSS selectors to extract specific content sections. " +
      "For simple page/article reads to clean markdown. For multi-format, multi-engine, or API fetching with custom headers, use web_fetch instead.",
    args: {
      url: z.string().url().describe("Full URL of the page to read"),
      selector: z
        .string()
        .optional()
        .describe("CSS selector to extract specific content (e.g. '.main-content', '#article')"),
      engine: z
        .enum(["default", "browser"])
        .optional()
        .default("default")
        .describe("Render engine: 'default' for static HTML, 'browser' for JS-heavy SPAs"),
    },
    async execute(args) {
      const { url, selector, engine } = args;
      log.info("Reading page", { url, selector, engine });

      // SSRF protection: initial literal check plus a DNS preflight before any
      // request is made. A security refusal is terminal for every engine.
      const urlCheck = validateUrl(url);
      if (!urlCheck.ok) {
        log.warn("SSRF guard blocked URL", { url, reason: urlCheck.error });
        return formatError(url, `Blocked: ${urlCheck.error}`);
      }
      const resolvedCheck = await validateResolvedUrl(url);
      if (!resolvedCheck.ok) {
        log.warn("SSRF guard blocked resolved URL", { url, reason: resolvedCheck.error });
        return formatError(url, `Blocked: ${resolvedCheck.error}`);
      }

      try {
        // The Jina fallback is only allowed for URLs that carry no credentials;
        // a credential-bearing URL is read locally and never sent to a third party.
        const jinaAllowed = !hasUrlCredentials(url);
        const block: BlockContext = { reason: null };

        // Browser engine: try the local browser renderers first.
        if (engine === "browser") {
          const caps = await detectBrowserCapabilities();
          if (caps.crawlee) {
            log.info("Trying Crawlee PlaywrightCrawler", { url });
            const crawleeResult = await fetchWithCrawlee(url, selector);
            if (crawleeResult) return crawleeResult;
          } else if (caps.playwright) {
            log.info("Trying raw Playwright", { url });
            const pwResult = await fetchWithPlaywright(url, { selector });
            if (pwResult) return pwResult;
          }

          log.info("Browser backends exhausted, falling back to local fetch", { url });
          const localBrowserResult = await tryLocalFetch(url, block);
          if (localBrowserResult) return localBrowserResult;

          if (jinaAllowed) {
            const jinaResult = await tryJinaReader(url, selector, engine);
            if (jinaResult) return jinaResult;
          }
          return failedReadError(url, block, jinaAllowed);
        }

        // Default engine: read locally first. Only when that fails do we
        // degrade to Jina Reader (and only for credential-free URLs).
        const localResult = await tryLocalFetch(url, block);
        if (localResult) return localResult;

        if (jinaAllowed) {
          const jinaResult = await tryJinaReader(url, selector, engine);
          if (jinaResult) return jinaResult;
        }

        return failedReadError(url, block, jinaAllowed);
      } catch (error) {
        if (error instanceof WebRequestSecurityError) {
          log.warn("Request blocked during read", { url, reason: error.message });
          return formatError(url, `Blocked: ${error.message}`);
        }
        throw error;
      }
    },
  });
}

function failedReadError(url: string, block: BlockContext, jinaAllowed: boolean): string {
  const jinaNote = jinaAllowed ? "" : " Jina Reader was skipped because the URL contains credentials.";
  if (block.reason !== null) {
    return formatError(
      url,
      `All sources failed. The site appears to be blocking automated access (${block.reason}). ` +
        'Try engine: "browser" to render the page with a real browser, or retry later.' +
        jinaNote,
    );
  }
  return formatError(
    url,
    "All sources failed. The URL may be inaccessible or blocking automated access." + jinaNote,
  );
}

async function tryJinaReader(
  url: string,
  selector: string | undefined,
  engine: string,
): Promise<string | null> {
  const result = await fetchJinaReader({
    targetUrl: url,
    timeoutSec: 15,
    maxRetries: 2,
    baseDelayMs: 2000,
    selector,
    ...(engine === "browser" ? { engine: "browser" as const } : {}),
  });

  if (!result.ok) {
    log.warn("Jina Reader failed", {
      url,
      kind: result.kind,
      error: result.message,
    });
    return null;
  }

  const content = truncateByBytes(result.text, MAX_OUTPUT_BYTES, {
    marker: "\n\n... (truncated to 30KB)",
    boundary: "newline",
    minBoundaryRatio: 0.8,
  }).text;

  log.info("Jina Reader succeeded", { url, bytes: Buffer.byteLength(content) });
  return content;
}

/**
 * Last-resort static fetch of a page, converted to markdown.
 *
 * Reads through {@link readBodyCapped}, decodes with the response charset and
 * classifies the result with {@link detectBlockSignal}: a corroborated block
 * (Cloudflare challenge, protection provider header or interstitial marker)
 * fills the caller's {@link BlockContext} and returns null, so the final error
 * can say the site refused automated access instead of pretending the page was
 * simply unavailable.
 *
 * @param url - Absolute target URL.
 * @param block - Mutable slot recording a block signal, when one was seen.
 * @returns Markdown, or null when the fetch failed or was blocked.
 */
async function tryLocalFetch(url: string, block: BlockContext): Promise<string | null> {
  try {
    const response = await fetchWithTimeout(
      url,
      { headers: buildBrowserHeaders() },
      15000,
    );

    const contentType = response.headers.get("content-type") || "";
    const { bytes } = await readBodyCapped(response);
    const { text } = decodeText(bytes, contentType);

    const signal = detectBlockSignal({
      status: response.status,
      headers: response.headers,
      bodySample: text.slice(0, BLOCK_INSPECT_CHARS),
      // The sample is truncated, so declare the real size; otherwise the
      // advisory 2xx guard would misread a long legitimate page as blocked.
      bodyLength: text.length,
    });
    if (signal.blocked) {
      log.warn("Local fetch looks blocked", {
        url,
        status: response.status,
        provider: signal.provider,
        reason: signal.reason,
      });
      block.reason = signal.reason;
      return null;
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }

    if (!contentType.includes("html") && !contentType.includes("xml") && !contentType.includes("text")) {
      throw new Error(`Unsupported content type: ${contentType}`);
    }

    const markdown = convertHtmlToMarkdown(text, url);

    log.info("Local fetch succeeded", { url, bytes: Buffer.byteLength(markdown) });
    return markdown;
  } catch (error) {
    if (error instanceof WebRequestSecurityError) throw error;
    log.warn("Local fetch failed", { url, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

function formatError(url: string, message: string): string {
  return `## Error Reading Page\n\n**URL:** ${url}\n\n**Error:** ${message}\n\nTry:\n- Verify the URL is correct and accessible\n- Use \`engine: "browser"\` for JavaScript-rendered pages\n- Use a \`selector\` to target specific content`;
}
