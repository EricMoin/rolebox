/**
 * Static layering regressions (M-7): platform adapters must not import the
 * CLI layer, the dispatch metrics singleton, or copilot prompt domain types.
 */
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import {
  hasImportResolvingTo,
  readSource,
  resolvedImportReferences,
  type ParsedSource,
} from "../../../../../helpers/ast-inspect.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../../../");

function read(relative: string): ParsedSource {
  return readSource(resolve(REPO_ROOT, relative));
}

/**
 * Imports whose specifier text or resolved target falls under one of the
 * forbidden module prefixes (file extension or directory subtree included).
 */
function importsInto(source: ParsedSource, prefixes: readonly string[]) {
  const absolutePrefixes = prefixes.map((prefix) => resolve(REPO_ROOT, prefix));
  return resolvedImportReferences(source).filter((reference) => {
    if (prefixes.some((prefix) => reference.specifier.includes(prefix))) return true;
    if (reference.resolvedPath === undefined) return false;
    return absolutePrefixes.some((prefix) =>
      reference.resolvedPath === prefix ||
      reference.resolvedPath!.startsWith(`${prefix}/`) ||
      reference.resolvedPath!.startsWith(`${prefix}.`)
    );
  });
}

describe("platform adapter layering guard (M-7)", () => {
  it("keeps the monitor route independent of cli monitor reader and dispatch metrics", () => {
    const source = read("src/platform/adapters/dsh/web/routes/web-rolebox-monitor-route.ts");
    // Positive control: the AST scan observes the route's real sibling imports.
    expect(
      hasImportResolvingTo(
        source,
        resolve(REPO_ROOT, "src/platform/adapters/dsh/web/routes/web-route-http.ts"),
      ),
    ).toBe(true);
    expect(
      importsInto(source, ["cli/commands/monitor", "dispatch/persistence/metrics"]),
    ).toEqual([]);
  });

  it("resolves Antigravity state through platform paths, not cli/paths", () => {
    const source = read("src/platform/adapters/antigravity/hooks/state.ts");
    // Positive control: the platform paths import resolves to its real target.
    expect(
      hasImportResolvingTo(source, resolve(REPO_ROOT, "src/platform/paths.ts")),
    ).toBe(true);
    expect(importsInto(source, ["cli/paths"])).toEqual([]);
  });

  it("keeps the copilot route free of copilot prompt domain type imports", () => {
    const route = read("src/platform/adapters/dsh/web/routes/web-copilot-route.ts");
    // Positive control: the route still resolves its local copilot seam.
    expect(
      hasImportResolvingTo(
        route,
        resolve(REPO_ROOT, "src/platform/adapters/dsh/web/copilot-intent.ts"),
      ),
    ).toBe(true);
    expect(importsInto(route, ["copilot/draft/prompt"])).toEqual([]);
  });
});
