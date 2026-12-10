import { describe, it, expect } from "vitest";
import { parseDuckDuckGoHtml, parseDuckDuckGoResults } from "../../src/web/duckduckgo.ts";
import * as cheerio from "cheerio";

function html(results: string): string {
  return `<html><body>${results}</body></html>`;
}

function result(title: string, href: string, snippet?: string): string {
  return `<div class="result">
    <h2><a href="${href}">${title}</a></h2>
    ${snippet === undefined ? "" : `<a class="result__snippet">${snippet}</a>`}
  </div>`;
}

describe("parseDuckDuckGoHtml", () => {
  it("parses wrapped and direct result links", () => {
    const parsed = parseDuckDuckGoHtml(html(
      result("Wrapped", "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage%3Fa%3D1%26b%3D2", "Snippet A") +
      result("Direct", "https://example.org/direct", "Snippet B"),
    ), 5);
    expect(parsed).toEqual([
      { title: "Wrapped", url: "https://example.com/page?a=1&b=2", snippet: "Snippet A" },
      { title: "Direct", url: "https://example.org/direct", snippet: "Snippet B" },
    ]);
  });

  it("honours maxResults and skips empty titles", () => {
    const parsed = parseDuckDuckGoHtml(html(
      result("One", "https://one.example/") +
      result("", "https://empty.example/") +
      result("Two", "https://two.example/") +
      result("Three", "https://three.example/"),
    ), 2);
    expect(parsed.map((r) => r.title)).toEqual(["One", "Two"]);
  });

  it("skips a malformed percent-encoded URL without dropping the rest", () => {
    const bad = "//duckduckgo.com/l/?uddg=%E0%A4%A";
    const parsed = parseDuckDuckGoHtml(html(
      result("Bad encoding", bad) +
      result("Still works", "https://good.example/path", "ok"),
    ), 5);
    expect(parsed).toEqual([
      { title: "Still works", url: "https://good.example/path", snippet: "ok" },
    ]);
  });

  it("rejects non-http(s) schemes and relative links", () => {
    const parsed = parseDuckDuckGoHtml(html(
      result("JS", "javascript:alert(1)") +
      result("Data", "data:text/html,<b>x</b>") +
      result("FTP", "ftp://example.com/file") +
      result("Relative", "/local/path") +
      result("Mail", "mailto:user@example.com") +
      result("Encoded JS", "//duckduckgo.com/l/?uddg=javascript%3Aalert(1)") +
      result("Good", "http://plain.example/x"),
    ), 10);
    expect(parsed.map((r) => r.title)).toEqual(["Good"]);
    expect(parsed[0]!.url).toBe("http://plain.example/x");
  });

  it("defaults a missing snippet and trims title/snippet text", () => {
    const parsed = parseDuckDuckGoHtml(html(
      `<div class="result"><h2><a href="https://trim.example/">
         Trimmed   Title
      </a></h2></div>` +
      result("With snippet", "https://x.example/", "  padded snippet  "),
    ), 5);
    expect(parsed[0]).toMatchObject({ title: "Trimmed   Title", snippet: "(no snippet)" });
    expect(parsed[1]!.snippet).toBe("padded snippet");
  });

  it("returns an empty array for empty or unrelated HTML", () => {
    expect(parseDuckDuckGoHtml("", 5)).toEqual([]);
    expect(parseDuckDuckGoHtml("<html><body><p>nothing</p></body></html>", 5)).toEqual([]);
    expect(parseDuckDuckGoResults(cheerio.load("<html></html>"), 5)).toEqual([]);
  });

  it("returns at most the requested number from parseDuckDuckGoResults", () => {
    const $ = cheerio.load(html(
      result("A", "https://a.example/") +
      result("B", "https://b.example/") +
      result("C", "https://c.example/") +
      result("D", "https://d.example/"),
    ));
    expect(parseDuckDuckGoResults($, 3).map((r) => r.title)).toEqual(["A", "B", "C"]);
    expect(parseDuckDuckGoResults($, 0)).toEqual([]);
  });
});
