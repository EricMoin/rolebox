import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import { createSubLogger } from "../logger.ts";

const log = createSubLogger("web:duckduckgo");

export interface DuckDuckGoSerpResult {
  title: string;
  url: string;
  snippet: string;
}

/** Resolve one DuckDuckGo result link to an http(s) URL, or null to skip it. */
function resolveResultUrl(href: string): string | null {
  let raw = href.trim();
  if (raw === "") return null;

  const wrapped = /[?&]uddg=([^&]+)/.exec(raw);
  if (wrapped) {
    try {
      raw = decodeURIComponent(wrapped[1]!);
    } catch (error) {
      log.debug("Skipping DuckDuckGo result with invalid URL encoding", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Parse DuckDuckGo HTML SERP results from an already-loaded Cheerio document.
 */
export function parseDuckDuckGoResults($: CheerioAPI, maxResults: number): DuckDuckGoSerpResult[] {
  const results: DuckDuckGoSerpResult[] = [];

  $(".result").each((_i, el) => {
    if (results.length >= maxResults) return false;
    const $el = $(el);
    const titleEl = $el.find("h2 a");
    const title = titleEl.text().trim();
    const href = titleEl.attr("href") || "";
    const url = resolveResultUrl(href);
    const snippet = $el.find(".result__snippet").text().trim();

    if (!title || url === null) return;
    results.push({
      title,
      url,
      snippet: snippet || "(no snippet)",
    });
  });

  return results;
}

/** Parse raw DuckDuckGo HTML into SERP results. */
export function parseDuckDuckGoHtml(html: string, maxResults: number): DuckDuckGoSerpResult[] {
  return parseDuckDuckGoResults(cheerio.load(html), maxResults);
}
