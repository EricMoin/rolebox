import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatchMetricsTool } from "../../src/dispatch/tools.ts";
import { makeToolContext } from "../helpers/tool-context.ts";

const roots: string[] = [];
const originalExport = process.env.ROLEBOX_METRICS_EXPORT;
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (originalExport === undefined) delete process.env.ROLEBOX_METRICS_EXPORT;
  else process.env.ROLEBOX_METRICS_EXPORT = originalExport;
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dispatch-metrics-export-"));
  roots.push(root);
  return { root, tool: createDispatchMetricsTool(), context: makeToolContext({ directory: root, worktree: root }) };
}

describe("dispatch_metrics export_path confinement", () => {
  it("writes inside the workspace, creating parent directories and no fixed tmp", async () => {
    const f = fixture();
    const answer = String(await f.tool.execute({ export_path: "state/metrics.json" } as never, f.context));
    expect(answer).toContain("Dispatch Metrics");
    const target = join(f.root, "state", "metrics.json");
    expect(JSON.parse(readFileSync(target, "utf8"))).toHaveProperty("counters");
    expect(readdirSync(join(f.root, "state")).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses traversal and absolute paths outside the workspace", async () => {
    const f = fixture();
    const outside = mkdtempSync(join(tmpdir(), "dispatch-metrics-outside-"));
    roots.push(outside);
    for (const target of ["../escape.json", join(outside, "escape.json")]) {
      const answer = String(await f.tool.execute({ export_path: target } as never, f.context));
      expect(answer).toContain("dispatch_metrics export failed");
      expect(answer).toContain("outside the workspace root");
    }
    expect(existsSync(join(f.root, "..", "escape.json"))).toBe(false);
    expect(existsSync(join(outside, "escape.json"))).toBe(false);
  });

  it("confines the ROLEBOX_METRICS_EXPORT fallback too", async () => {
    const f = fixture();
    const outside = mkdtempSync(join(tmpdir(), "dispatch-metrics-env-outside-"));
    roots.push(outside);
    process.env.ROLEBOX_METRICS_EXPORT = join(outside, "env.json");
    const refused = String(await f.tool.execute({} as never, f.context));
    expect(refused).toContain("dispatch_metrics export failed");
    expect(existsSync(join(outside, "env.json"))).toBe(false);

    process.env.ROLEBOX_METRICS_EXPORT = "env/metrics.json";
    await f.tool.execute({} as never, f.context);
    expect(existsSync(join(f.root, "env", "metrics.json"))).toBe(true);
  });
});
