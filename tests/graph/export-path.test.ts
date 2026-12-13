import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphApplication } from "../../src/graph/application/graph-application.ts";
import { makeToolContext } from "../helpers/tool-context.ts";

const roots: string[] = [];
const apps: GraphApplication[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "graph-export-"));
  roots.push(root);
  const app = GraphApplication.open({
    workspaceDir: root, storeRoot: join(root, "store"), env: {},
    declareInvocationIdentity: false, deliver() {},
  });
  apps.push(app);
  const tools = app.createTools();
  const call = async (args: Record<string, unknown>) => tools.graph_status!.execute(
    args,
    makeToolContext({ sessionID: "parent", agent: "parent", directory: root, worktree: root }),
  );
  await tools.graph_declare!.execute(
    { declaration: { version: 3, name: "export-flow", nodes: [{ id: "work", agent: "worker", prompt: "Do it", outcomes: [{ id: "done" }] }], edges: [] } },
    makeToolContext({ sessionID: "parent", agent: "parent", directory: root, worktree: root }),
  );
  return { root, call };
}

describe("graph_status export_path confinement", () => {
  it("writes a relative path inside the workspace", async () => {
    const f = await fixture();
    const answer = String(await f.call({ graph_id: "export-flow", format: "json", export_path: "out/status.json" }));
    expect(answer).toContain("Exported graph query");
    expect(JSON.parse(readFileSync(join(f.root, "out", "status.json"), "utf8")).graph_id).toBe("export-flow");
  });

  it("refuses traversal and outside absolute paths without writing", async () => {
    const f = await fixture();
    const outside = mkdtempSync(join(tmpdir(), "graph-export-outside-"));
    roots.push(outside);
    for (const target of ["../escape.json", join(outside, "escape.json")]) {
      const answer = String(await f.call({ graph_id: "export-flow", format: "json", export_path: target }));
      expect(answer).toContain("graph_status failed");
      expect(answer).toContain("outside the workspace root");
    }
    expect(existsSync(join(f.root, "..", "escape.json"))).toBe(false);
    expect(existsSync(join(outside, "escape.json"))).toBe(false);
  });
});
