import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { createSubLogger } from "../logger.ts";
import { truncateByBytes } from "./text-truncate.ts";

const log = createSubLogger("web:html-md");

const MAX_OUTPUT_BYTES = 30 * 1024; // 30KB

/**
 * Largest HTML document parsed by Cheerio/Turndown. The output is capped at
 * 30 KB anyway; bounding the input before parsing prevents a hostile multi-MB
 * document from multiplying into a much larger DOM + conversion spike.
 */
export const MAX_HTML_INPUT_BYTES = 2 * 1024 * 1024; // 2 MiB

/** Largest browser `page.content()` / `innerHTML` string we will convert. */
export const MAX_BROWSER_CONTENT_BYTES = MAX_HTML_INPUT_BYTES;

/**
 * Truncate an HTML string to at most `maxBytes` UTF-8 bytes without splitting a
 * multi-byte character. Used before parsing and for browser content reads.
 */
export function capHtmlToBytes(html: string, maxBytes = MAX_HTML_INPUT_BYTES): string {
  if (typeof html !== "string" || html.length === 0) return html;
  const buffer = Buffer.from(html, "utf8");
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (buffer.byteLength <= cap) return html;
  let end = Math.min(Math.max(0, cap), buffer.byteLength);
  while (end > 0 && end < buffer.byteLength && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

// Elements to remove from HTML before conversion
const REMOVE_SELECTORS = [
  "script", "style", "noscript", "iframe", "svg",
  "nav", "footer", "header", "aside",
  "[role='navigation']", "[role='banner']", "[role='contentinfo']",
  ".ads", ".advertisement", ".cookie-banner", ".popup",
].join(", ");

// Configure Turndown for LLM-friendly output
function createTurndownService(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    fence: "```",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
    hr: "---",
  });
  td.use(gfm);
  // Remove empty links and images with no meaningful content
  td.addRule("removeEmptyLinks", {
    filter: (node) => node.nodeName === "A" && !node.textContent?.trim(),
    replacement: () => "",
  });
  return td;
}

const turndown = createTurndownService();

/**
 * Convert raw HTML to clean, LLM-friendly Markdown.
 * Strips navigation, scripts, ads, and other boilerplate.
 * Truncates output to 30KB.
 */
export function convertHtmlToMarkdown(html: string, url?: string): string {
  // Bound the source BEFORE parsing: Cheerio builds the whole DOM and Turndown
  // walks it, so a huge response must not be expanded before truncation.
  const boundedHtml = capHtmlToBytes(html, MAX_HTML_INPUT_BYTES);
  try {
    const $ = cheerio.load(boundedHtml);

    // Remove unwanted elements
    $(REMOVE_SELECTORS).remove();

    // Try to extract main content area, fallback to full body
    let content = $("main").html()
      || $("article").html()
      || $("[role='main']").html()
      || $(".content, .post, .article, .entry-content, #content, #main").first().html()
      || $("body").html()
      || boundedHtml;

    // Convert HTML to Markdown
    let markdown = turndown.turndown(content);

    // Clean up excessive whitespace (3+ newlines → 2)
    markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();

    // Add source attribution
    if (url) {
      markdown = `> Source: ${url}\n\n${markdown}`;
    }

    // Truncate if needed, counting the marker against the byte budget.
    return truncateByBytes(markdown, MAX_OUTPUT_BYTES, {
      marker: "\n\n... (truncated to 30KB)",
      boundary: "newline",
      minBoundaryRatio: 0.8,
    }).text;
  } catch (error) {
    log.warn("HTML-to-Markdown conversion failed", { url, error });
    // Fallback: strip HTML tags naively
    const stripped = boundedHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const result = url ? `> Source: ${url}\n\n${stripped}` : stripped;
    return truncateByBytes(result, MAX_OUTPUT_BYTES, {
      marker: "\n\n... (truncated to 30KB)",
      boundary: "newline",
      minBoundaryRatio: 0.8,
    }).text;
  }
}
