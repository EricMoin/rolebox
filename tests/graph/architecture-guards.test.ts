/**
 * Graph layering and shared-reader guards (M-08 / M-09).
 *
 * The graph layer must stay acyclic under its TYPE imports too (they are erased
 * at runtime but still fix module ownership), the domain model must remain a
 * leaf, and the untrusted-value readers must have one canonical home.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

const GRAPH_SOURCE = resolve("src/graph");

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (path.endsWith(".ts")) files.push(path);
  }
  return files;
}

function importGraph(): Map<string, string[]> {
  const files = sourceFiles(GRAPH_SOURCE);
  const known = new Set(files.map(file => normalize(file)));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const dependencies: string[] = [];
    for (const match of source.matchAll(/from\s+"(\.[^"]+)"/g)) {
      const dependency = normalize(resolve(dirname(file), match[1]!));
      if (known.has(dependency)) dependencies.push(dependency);
    }
    graph.set(normalize(file), dependencies);
  }
  return graph;
}

function stronglyConnectedCycles(graph: Map<string, string[]>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];
  const visit = (node: string): void => {
    indices.set(node, index);
    low.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!indices.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node)!, low.get(next)!));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, indices.get(next)!));
      }
    }
    if (low.get(node) === indices.get(node)) {
      const component: string[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) cycles.push(component.map(file => relative(process.cwd(), file)));
    }
  };
  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
  return cycles;
}

function source(relativePath: string): string {
  return readFileSync(join(GRAPH_SOURCE, relativePath), "utf8");
}

describe("graph layer architecture", () => {
  it("has no type or value import cycle inside src/graph", () => {
    expect(stronglyConnectedCycles(importGraph())).toEqual([]);
  });

  it("keeps the domain model a leaf and lower layers off host/outcome/policy", () => {
    expect(source("domain/model.ts")).not.toMatch(/from\s+"\.\.\/(compiler|host|outcome|ledger|store|policy)\//);
    expect(source("store/graph-store.ts")).not.toMatch(/from\s+"\.\.\/(host|outcome|policy)\//);
    expect(source("store/records.ts")).not.toMatch(/from\s+"\.\.\/(host|outcome|policy)\//);
    expect(source("policy/worker-delegation.ts")).not.toMatch(/from\s+"\.\.\/host\//);
  });

  it("keeps extracted phase modules below their facade with no reverse import", () => {
    const reverse: Array<[string, string]> = [
      ["store/execution-writes.ts", "store/graph-store.ts"],
      ["store/control-writes.ts", "store/graph-store.ts"],
      ["store/approval-writes.ts", "store/graph-store.ts"],
      ["store/store-rows.ts", "store/graph-store.ts"],
      ["host/outcome-host-assembly.ts", "host/outcome-host.ts"],
      ["host/outcome-host-recovery.ts", "host/outcome-host.ts"],
      ["host/outcome-host-cancel.ts", "host/outcome-host.ts"],
      ["outcome/runtime-run-mint.ts", "outcome/runtime.ts"],
      ["outcome/runtime-reduce.ts", "outcome/runtime.ts"],
      ["outcome/runtime-settlement.ts", "outcome/runtime.ts"],
      ["outcome/runtime-resume.ts", "outcome/runtime.ts"],
      ["outcome/runtime-reexecution.ts", "outcome/runtime.ts"],
    ];
    for (const [module, facade] of reverse) {
      const specifier = "./" + facade.split("/").pop()!;
      expect(source(module).includes(`from "${specifier}"`), module).toBe(false);
    }
    expect(source("store/graph-store.ts")).toContain('from "./execution-writes.ts"');
    expect(source("store/graph-store.ts")).toContain('from "./control-writes.ts"');
    expect(source("store/graph-store.ts")).toContain('from "./approval-writes.ts"');
    expect(source("host/outcome-host.ts")).toContain('from "./outcome-host-assembly.ts"');
    expect(source("host/outcome-host.ts")).toContain('from "./outcome-host-recovery.ts"');
    expect(source("host/outcome-host.ts")).toContain('from "./outcome-host-cancel.ts"');
    for (const module of ["runtime-run-mint", "runtime-reduce", "runtime-settlement", "runtime-resume", "runtime-reexecution"]) {
      expect(source("outcome/runtime.ts")).toContain(`from "./${module}.ts"`);
    }
  });

  it("routes every completion channel through the one settlement wrapper", () => {
    const runtime = source("outcome/runtime.ts");
    expect(runtime.match(/return this\.withCompletion\(result, completion\);/g)).toHaveLength(3);
    expect(runtime.match(/\.\.\.result, completion/g)?.length ?? 0).toBe(3);
  });

  it("keeps one canonical definition for each shared reader", () => {
    const files = sourceFiles(GRAPH_SOURCE);
    const canonical: Record<string, string[]> = {
      errorText: [],
      describeValue: ["domain/reading.ts"],
      isRecord: ["domain/reading.ts"],
      isPlainRecord: ["domain/reading.ts"],
      nonEmptyString: ["domain/reading.ts"],
      hasExactKeys: ["domain/reading.ts"],
      compareText: ["domain/reading.ts"],
      freezeDeep: ["domain/reading.ts"],
      asRow: ["store/row-readers.ts"],
      readText: ["store/row-readers.ts"],
      requireIdentifier: ["store/row-readers.ts"],
      isAlreadyPublished: [],
      errorCodeOf: [],
      discardTemporary: [],
    };
    for (const [name, expected] of Object.entries(canonical)) {
      const definitions = files.filter(file => new RegExp(`(?:export )?function ${name}\\s*\\(`).test(readFileSync(file, "utf8")))
        .map(file => relative(GRAPH_SOURCE, file).replaceAll("\\", "/"));
      expect(definitions).toEqual(expected);
    }
    for (const file of files) {
      expect(readFileSync(file, "utf8")).not.toContain("function errorText(");
    }
    const publish = readFileSync(resolve("src/utils/atomic-publish.ts"), "utf8");
    for (const name of ["isAlreadyPublished", "errorCodeOf", "discardTemporary"]) {
      expect(publish.match(new RegExp(`export function ${name}\\s*\\(`, "g"))).toHaveLength(1);
    }
    const rows = source("store/row-readers.ts");
    for (const name of ["asRow", "readText", "requireIdentifier"]) {
      expect(rows.match(new RegExp(`export function ${name}\\s*\\(`, "g"))).toHaveLength(1);
    }
  });
});
