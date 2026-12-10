/**
 * Static layering regressions (M-7): platform adapters must not import the
 * CLI layer, the dispatch metrics singleton, or copilot prompt domain types.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function source(relative: string): string {
  return readFileSync(join(import.meta.dirname, "../../../../../../", relative), "utf-8");
}

describe("platform adapter layering guard (M-7)", () => {
  it("keeps the monitor route independent of cli monitor reader and dispatch metrics", () => {
    const text = source("src/platform/adapters/dsh/web/routes/web-rolebox-monitor-route.ts");
    expect(text).not.toContain("cli/commands/monitor");
    expect(text).not.toContain("dispatch/persistence/metrics");
    expect(text).toContain("readEngineGraphs");
    expect(text).toContain("metricsSnapshot");
  });

  it("resolves Antigravity state through platform paths, not cli/paths", () => {
    const text = source("src/platform/adapters/antigravity/hooks/state.ts");
    expect(text).not.toContain("cli/paths");
    expect(text).toContain("roleboxDataDir");
  });

  it("keeps the copilot route free of copilot prompt domain type imports", () => {
    const route = source("src/platform/adapters/dsh/web/routes/web-copilot-route.ts");
    expect(route).not.toContain("copilot/draft/prompt");
    expect(route).toContain("CopilotDraftIntent");
  });
});
