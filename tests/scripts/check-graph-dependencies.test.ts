import { spawnProcessSync } from "../../scripts/node-process.ts";

/**
 * Tests for `scripts/check-graph-dependencies.ts`: the live tree is clean, the
 * command contract exits 0 there and 1 on a fixture importing a retired graph
 * module, and computed import specifiers are reported for review.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  checkGraphDependencies,
  RETIRED_GRAPH_MODULES,
  type GraphDependencyReport,
} from "../../scripts/check-graph-dependencies.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT = join(ROOT, "scripts/check-graph-dependencies.ts");
const fixtures: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rolebox-graph-dependencies-"));
  fixtures.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function runCli(root?: string): { exitCode: number; stdout: string; stderr: string } {
  const cmd = root === undefined
    ? [process.execPath, SCRIPT]
    : [process.execPath, SCRIPT, "--root", root];
  const result = spawnProcessSync({ cmd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the graph dependency guard", () => {
  it("passes on this tree and scans a meaningful number of source files", () => {
    const report = checkGraphDependencies(ROOT);
    expect(report.retiredDependencies).toEqual([]);
    expect(report.sourceFiles).toBeGreaterThan(100);
    expect(report.importSites).toBeGreaterThan(100);
  });

  it("exits 0 with a clean report on this tree", () => {
    const { exitCode, stdout, stderr } = runCli();
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const report = JSON.parse(stdout) as GraphDependencyReport;
    expect(report.retiredDependencies).toEqual([]);
    expect(report.sourceFiles).toBeGreaterThan(100);
  });

  it("names a retired dependency and exits 1 on a violating fixture", () => {
    const retired = [...RETIRED_GRAPH_MODULES][0]!;
    const relativeSpecifier = `./${retired.slice("src/".length)}.ts`;
    const root = fixture({
      "src/entry.ts": `export { x } from "${relativeSpecifier}";\n`,
      "src/ok.ts": 'export const x = 1;\n',
    });
    const report = checkGraphDependencies(root);
    expect(report.retiredDependencies).toEqual([`src/entry.ts -> ${retired}`]);

    const { exitCode, stdout, stderr } = runCli(root);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(`src/entry.ts -> ${retired}`);
    const cliReport = JSON.parse(stdout) as GraphDependencyReport;
    expect(cliReport.retiredDependencies).toEqual([`src/entry.ts -> ${retired}`]);
  });

  it("reports computed import specifiers for manual review", () => {
    const root = fixture({
      "src/dynamic.ts": "const name = './graph/tools/status-queries.ts';\nexport const load = () => import(name);\n",
    });
    const report = checkGraphDependencies(root);
    expect(report.computedImportsForReview).toEqual(["src/dynamic.ts:2"]);
    expect(report.retiredDependencies).toEqual([]);
  });
});
