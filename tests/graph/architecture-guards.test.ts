/**
 * Graph layering and shared-reader guards (M-08 / M-09).
 *
 * The graph layer must stay acyclic under its TYPE imports too (they are erased
 * at runtime but still fix module ownership), the domain model must remain a
 * leaf, and the untrusted-value readers must have one canonical home.
 *
 * Every source guard below inspects the real TypeScript AST via
 * `tests/helpers/ast-inspect.ts`; comments and string literals cannot satisfy or
 * trigger a guard.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, statSync } from "node:fs";
import { join, normalize, relative, resolve } from "node:path";
import {
  callsMatching,
  classDeclarations,
  exportedNames,
  exportsOf,
  forbiddenImports,
  functionDeclarationCount,
  functionDeclarations,
  hasExport,
  hasIdentifier,
  hasImport,
  identifiers,
  importedBindings,
  importsResolvingTo,
  importSpecifiers,
  interfaceDeclarations,
  literalOccurrences,
  methodDeclarations,
  newExpressions,
  objectLiterals,
  parseSourceText,
  propertyAccesses,
  propertyDeclarations,
  readSource,
  resolvedImportReferences,
  stringLiterals,
  stringLiteralsContaining,
  typeAliasDeclarations,
  typeAssertions,
  variableDeclarations,
  type ImportReference,
  type ParsedSource,
} from "../helpers/ast-inspect.ts";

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
    const parsed = readSource(file);
    const dependencies: string[] = [];
    for (const reference of resolvedImportReferences(parsed)) {
      if (reference.resolvedPath !== undefined && known.has(reference.resolvedPath)) {
        dependencies.push(reference.resolvedPath);
      }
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

const sourceCache = new Map<string, ParsedSource>();

function sourceAt(absolutePath: string): ParsedSource {
  const cached = sourceCache.get(absolutePath);
  if (cached !== undefined) return cached;
  const parsed = readSource(absolutePath);
  sourceCache.set(absolutePath, parsed);
  return parsed;
}

function source(relativePath: string): ParsedSource {
  return sourceAt(join(GRAPH_SOURCE, relativePath));
}

type UpwardLayers = ReadonlySet<string>;

function forbiddenUpwardImport(layers: UpwardLayers): (specifier: string) => boolean {
  return (specifier) => {
    if (!specifier.startsWith("../")) return false;
    const rest = specifier.slice(3);
    const slash = rest.indexOf("/");
    if (slash <= 0) return false;
    return layers.has(rest.slice(0, slash));
  };
}

const DOMAIN_FORBIDDEN: UpwardLayers = new Set([
  "compiler",
  "host",
  "outcome",
  "ledger",
  "store",
  "policy",
]);
const STORE_FORBIDDEN: UpwardLayers = new Set(["host", "outcome", "policy"]);
const POLICY_FORBIDDEN: UpwardLayers = new Set(["host"]);

function hasForbiddenUpwardImport(parsed: ParsedSource, layers: UpwardLayers): ImportReference[] {
  return forbiddenImports(parsed, forbiddenUpwardImport(layers));
}

describe("graph layer architecture", () => {
  it("has no type or value import cycle inside src/graph", () => {
    const graph = importGraph();
    expect(graph.size).toBeGreaterThan(0);
    // Positive control: the extracted graph really carries relative edges.
    expect(graph.get(normalize(resolve(GRAPH_SOURCE, "outcome/runtime.ts"))))
      .toContain(normalize(resolve(GRAPH_SOURCE, "outcome/runtime-coordination.ts")));
    expect(stronglyConnectedCycles(graph)).toEqual([]);
  });

  it("keeps the domain model a leaf and lower layers off host/outcome/policy", () => {
    expect(hasForbiddenUpwardImport(source("domain/model.ts"), DOMAIN_FORBIDDEN)).toEqual([]);
    expect(hasForbiddenUpwardImport(source("store/graph-store.ts"), STORE_FORBIDDEN)).toEqual([]);
    expect(hasForbiddenUpwardImport(source("store/records.ts"), STORE_FORBIDDEN)).toEqual([]);
    for (const module of [
      "store/graph-store-class.ts",
      "store/store-types.ts",
      "store/store-connection.ts",
      "store/store-transactions.ts",
      "store/store-low-level.ts",
      "store/store-ledger-surface.ts",
      "store/store-definitions.ts",
      "store/store-execution-bindings.ts",
      "store/store-host-records.ts",
      "store/store-runs.ts",
      "store/store-approvals.ts",
      "store/store-views.ts",
      "store/row-readers.ts",
      "store/store-rows.ts",
    ]) {
      expect(hasForbiddenUpwardImport(source(module), STORE_FORBIDDEN), module).toEqual([]);
    }
    expect(hasForbiddenUpwardImport(source("policy/worker-delegation.ts"), POLICY_FORBIDDEN)).toEqual([]);
  });

  it("keeps extracted phase modules below their facade with no reverse import", () => {
    const reverse: Array<[string, string]> = [
      ["store/execution-writes.ts", "store/graph-store.ts"],
      ["store/control-writes.ts", "store/graph-store.ts"],
      ["store/approval-writes.ts", "store/graph-store.ts"],
      ["store/store-rows.ts", "store/graph-store.ts"],
      ["store/row-readers.ts", "store/graph-store.ts"],
      ["store/store-views.ts", "store/graph-store.ts"],
      ["store/store-views.ts", "store/graph-store-class.ts"],
      ["host/outcome-host-assembly.ts", "host/outcome-host.ts"],
      ["host/outcome-host-recovery.ts", "host/outcome-host.ts"],
      ["host/outcome-host-cancel.ts", "host/outcome-host.ts"],
      ["outcome/runtime-run-mint.ts", "outcome/runtime.ts"],
      ["outcome/runtime-reduce.ts", "outcome/runtime.ts"],
      ["outcome/runtime-settlement.ts", "outcome/runtime.ts"],
      ["outcome/runtime-resume.ts", "outcome/runtime.ts"],
      ["outcome/runtime-reexecution.ts", "outcome/runtime.ts"],
      ["outcome/runtime-coordination.ts", "outcome/runtime.ts"],
      ["outcome/runtime-startup.ts", "outcome/runtime.ts"],
      ["outcome/runtime-resume-flow.ts", "outcome/runtime.ts"],
      ["outcome/runtime-submission-channel.ts", "outcome/runtime.ts"],
      ["outcome/runtime-completion-channels.ts", "outcome/runtime.ts"],
      ["outcome/runtime-recovery.ts", "outcome/runtime.ts"],
      ["outcome/runtime-recovery-reconcile.ts", "outcome/runtime-recovery.ts"],
      ["application/graph-run-notices.ts", "application/graph-notifications.ts"],
      ["application/graph-notification-envelope.ts", "application/graph-notifications.ts"],
      ["application/graph-notification-render.ts", "application/graph-notifications.ts"],
      ["application/graph-notification-types.ts", "application/graph-notifications.ts"],
      ["application/graph-notification-delivery.ts", "application/graph-notifications.ts"],
    ];
    for (const [module, facade] of reverse) {
      expect(
        importsResolvingTo(source(module), join(GRAPH_SOURCE, facade)),
        module,
      ).toEqual([]);
    }
    for (const module of [
      "store/store-types.ts",
      "store/store-connection.ts",
      "store/store-transactions.ts",
      "store/store-low-level.ts",
      "store/store-ledger-surface.ts",
      "store/store-definitions.ts",
      "store/store-execution-bindings.ts",
      "store/store-host-records.ts",
      "store/store-runs.ts",
      "store/store-approvals.ts",
      "store/store-views.ts",
      "store/row-readers.ts",
    ]) {
      expect(
        importsResolvingTo(source(module), [
          join(GRAPH_SOURCE, "store/graph-store.ts"),
          join(GRAPH_SOURCE, "store/graph-store-class.ts"),
        ]),
        module,
      ).toEqual([]);
    }
    expect(hasImport(source("store/store-execution-bindings.ts"), "./execution-writes.ts")).toBe(true);
    expect(hasImport(source("store/store-runs.ts"), "./control-writes.ts")).toBe(true);
    expect(hasImport(source("store/store-approvals.ts"), "./approval-writes.ts")).toBe(true);
    expect(hasImport(source("store/graph-store-class.ts"), "./store-execution-bindings.ts")).toBe(true);
    expect(hasImport(source("store/graph-store-class.ts"), "./store-runs.ts")).toBe(true);
    expect(hasImport(source("store/graph-store-class.ts"), "./store-approvals.ts")).toBe(true);
    expect(hasImport(source("store/graph-store-class.ts"), "./store-views.ts")).toBe(true);
    expect(hasImport(source("store/graph-store.ts"), "./graph-store-class.ts")).toBe(true);
    expect(hasImport(source("host/outcome-host.ts"), "./outcome-host-assembly.ts")).toBe(true);
    expect(hasImport(source("host/outcome-host.ts"), "./outcome-host-recovery.ts")).toBe(true);
    expect(hasImport(source("host/outcome-host.ts"), "./outcome-host-cancel-coordinator.ts")).toBe(true);
    expect(hasImport(source("host/outcome-host-cancel-coordinator.ts"), "./outcome-host-cancel.ts")).toBe(true);
    for (const module of [
      "runtime-coordination",
      "runtime-startup",
      "runtime-resume-flow",
      "runtime-submission-channel",
      "runtime-completion-channels",
    ]) {
      expect(hasImport(source("outcome/runtime.ts"), `./${module}.ts`)).toBe(true);
    }
    for (const [module, extracted] of [
      ["outcome/runtime-startup.ts", "./runtime-run-mint.ts"],
      ["outcome/runtime-startup.ts", "./runtime-reexecution.ts"],
      ["outcome/runtime-submission-channel.ts", "./runtime-reduce.ts"],
      ["outcome/runtime-submission-channel.ts", "./runtime-settlement.ts"],
      ["outcome/runtime-resume-flow.ts", "./runtime-resume.ts"],
      ["outcome/runtime-recovery.ts", "./runtime-recovery-reconcile.ts"],
    ] as const) {
      expect(hasImport(source(module), extracted)).toBe(true);
    }
  });

  it("routes every completion channel through the one settlement wrapper", () => {
    const completions = source("outcome/runtime-completion-channels.ts");
    expect(callsMatching(completions, {
      callee: "this.withCompletion",
      args: ["result", "completion"],
      argCount: 2,
      returned: true,
    })).toHaveLength(3);
    const resultWithCompletion = objectLiterals(completions).filter((literal) =>
      literal.members.some((member, index) => {
        const next = literal.members[index + 1];
        return member.kind === "spread" &&
          member.spreadText === "result" &&
          next !== undefined &&
          (next.kind === "shorthand" || next.kind === "property") &&
          next.name === "completion";
      })
    );
    expect(resultWithCompletion).toHaveLength(3);
    expect(callsMatching(completions, {
      callee: "this.submissions.settleSubmission",
    })).toHaveLength(3);
    expect(identifiers(source("outcome/runtime.ts"), "withCompletion")).toEqual([]);
  });

  it("keeps one canonical definition for each shared reader", () => {
    const files = sourceFiles(GRAPH_SOURCE);
    const parsedFiles = files.map(file => ({
      relativePath: relative(GRAPH_SOURCE, file).replaceAll("\\", "/"),
      parsed: sourceAt(file),
    }));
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
      asStoreRow: ["store/row-readers.ts"],
      readText: ["store/row-readers.ts"],
      readStoreText: ["store/row-readers.ts"],
      readEpoch: ["store/row-readers.ts"],
      readStoreEpoch: ["store/row-readers.ts"],
      readStoreInteger: ["store/row-readers.ts"],
      readOptionalStoreText: ["store/row-readers.ts"],
      readOptionalStoreEpoch: ["store/row-readers.ts"],
      readOptionalStoreInteger: ["store/row-readers.ts"],
      readStoreJson: ["store/row-readers.ts"],
      readJsonBody: ["store/row-readers.ts"],
      readClosedText: ["store/row-readers.ts"],
      readStoreClosedText: ["store/row-readers.ts"],
      isClosedRecord: ["store/row-readers.ts"],
      readCount: ["store/row-readers.ts"],
      readAmount: ["store/row-readers.ts"],
      readOptionalAmount: ["store/row-readers.ts"],
      requireIdentifier: ["store/row-readers.ts"],
      requireEpoch: ["store/row-readers.ts"],
      requireStoreIdentifier: ["store/row-readers.ts"],
      requireStoreEpoch: ["store/row-readers.ts"],
      malformedRow: ["store/row-readers.ts"],
      malformedRowRefusal: ["store/row-readers.ts"],
      unreadableRow: ["store/row-readers.ts"],
      unreadableRecord: ["store/row-readers.ts"],
      readChangedRowCount: ["store/errors.ts"],

      isAlreadyPublished: [],
      errorCodeOf: [],
      discardTemporary: [],
    };
    const parsedDefinitions = parsedFiles.map(({ relativePath, parsed }) => ({
      relativePath,
      names: new Set(
        functionDeclarations(parsed)
          .map(info => info.name)
          .filter((name): name is string => name !== undefined),
      ),
    }));
    for (const [name, expected] of Object.entries(canonical)) {
      const definitions = parsedDefinitions
        .filter(({ names }) => names.has(name))
        .map(({ relativePath }) => relativePath);
      expect(definitions, name).toEqual(expected);
    }
    for (const { names, relativePath } of parsedDefinitions) {
      expect(names.has("errorText"), relativePath).toBe(false);
    }
    const exportedFunctionCounts = (parsed: ParsedSource): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const info of functionDeclarations(parsed, { exported: true })) {
        if (info.name === undefined) continue;
        counts.set(info.name, (counts.get(info.name) ?? 0) + 1);
      }
      return counts;
    };
    const publish = readSource(resolve("src/utils/atomic-publish.ts"));
    const publishCounts = exportedFunctionCounts(publish);
    for (const name of ["isAlreadyPublished", "errorCodeOf", "discardTemporary"]) {
      expect(publishCounts.get(name) ?? 0, name).toBe(1);
    }
    const rows = source("store/row-readers.ts");
    const rowCounts = exportedFunctionCounts(rows);
    for (const name of [
      "asRow",
      "asStoreRow",
      "readText",
      "readStoreText",
      "readEpoch",
      "readStoreEpoch",
      "readStoreInteger",
      "readOptionalStoreText",
      "readOptionalStoreEpoch",
      "readOptionalStoreInteger",
      "readStoreJson",
      "readJsonBody",
      "readClosedText",
      "readStoreClosedText",
      "isClosedRecord",
      "readCount",
      "readAmount",
      "readOptionalAmount",
      "requireIdentifier",
      "requireEpoch",
      "requireStoreIdentifier",
      "requireStoreEpoch",
      "malformedRow",
      "malformedRowRefusal",
      "unreadableRow",
      "unreadableRecord",
    ]) {
      expect(rowCounts.get(name) ?? 0, name).toBe(1);
    }
    const storeRows = source("store/store-rows.ts");
    expect(newExpressions(storeRows, {
      callee: "GraphStoreFormatError",
      args: [{ kind: "string", value: "malformed-row" }],
    })).toEqual([]);
    expect(hasImport(storeRows, "./row-readers.ts")).toBe(true);
  });
});

describe("ast-inspect helper controls", () => {
  it("detects imports by AST (including type-only and re-exports) and ignores comments and strings", () => {
    const parsed = parseSourceText(`
// import type { Ghost } from "../host/ghost.ts";
const decoy = 'from "../host/string.ts"';
import type { Real } from "../host/real.ts";
import { ok } from "../domain/ok.ts";
import "./side-effect.ts";
export { Policy } from "../policy/real.ts";
const dynamic = import("./dynamic.ts");
const required = require("./required.cjs");
`);
    const specifiers = importSpecifiers(parsed);
    expect(specifiers).toContain("../host/real.ts");
    expect(specifiers).toContain("./side-effect.ts");
    expect(specifiers).toContain("../policy/real.ts");
    expect(specifiers).toContain("./dynamic.ts");
    expect(specifiers).toContain("./required.cjs");
    expect(specifiers).not.toContain("../host/ghost.ts");
    expect(specifiers).not.toContain("../host/string.ts");

    const forbidden = forbiddenImports(parsed, forbiddenUpwardImport(DOMAIN_FORBIDDEN));
    expect(forbidden.map(entry => [entry.specifier, entry.kind, entry.typeOnly])).toEqual([
      ["../host/real.ts", "import", true],
      ["../policy/real.ts", "re-export", false],
    ]);
    expect(forbiddenImports(parsed, "./side-effect.ts")[0]?.kind).toBe("side-effect-import");
    expect(forbiddenImports(parsed, "./dynamic.ts")[0]?.kind).toBe("dynamic-import");
    expect(forbiddenImports(parsed, "./required.cjs")[0]?.kind).toBe("require");

    const bindings = importedBindings(parsed);
    expect(bindings.find(entry => entry.importedName === "Real")).toMatchObject({
      specifier: "../host/real.ts",
      importedName: "Real",
      localName: "Real",
      kind: "named",
      typeOnly: true,
    });
    expect(bindings.find(entry => entry.importedName === "ok")?.localName).toBe("ok");

    const allowed = parseSourceText('import { ok } from "../domain/ok.ts";');
    expect(forbiddenImports(allowed, forbiddenUpwardImport(DOMAIN_FORBIDDEN))).toEqual([]);
  });

  it("resolves relative imports for reverse-dependency guards with positive and negative controls", () => {
    const importerPath = join("fixture", "store", "module.ts");
    const importer = parseSourceText(
      'import { GraphStore } from "./graph-store.ts";\nimport { helper } from "./helper.ts";',
      importerPath,
    );
    expect(importsResolvingTo(importer, join("fixture", "store", "graph-store.ts"))).toHaveLength(1);
    expect(importsResolvingTo(importer, join("fixture", "store", "helper.ts"))).toHaveLength(1);
    expect(importsResolvingTo(importer, join("fixture", "store", "other.ts"))).toEqual([]);
    expect(hasImport(importer, "./graph-store.ts")).toBe(true);
    expect(hasImport(importer, "./other.ts")).toBe(false);

    const graph = new Map<string, string[]>([
      ["a.ts", ["b.ts"]],
      ["b.ts", ["a.ts"]],
    ]);
    const cycles = stronglyConnectedCycles(graph);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toHaveLength(2);
  });

  it("extracts exports and declarations structurally", () => {
    const parsed = parseSourceText(`
// export function ghost() {}
const text = "export function ghost() {}";
export { GraphStore } from "./graph-store-class.ts";
export function alpha<T>(x: string): void {}
export async function beta(): void {}
export class Reader {
  private snapshot: string;
  private read(execution: HostExecutionIdentity, flag?: boolean): void {}
}
export interface Options { readonly mode: string; }
export type Alias = string;
export const value = receiptWriteStatement(receipt, replacingRejected);
function localHidden() {}
`);
    expect(hasExport(parsed, "GraphStore", { kind: "named" })).toBe(true);
    expect(exportsOf(parsed).find(entry => entry.name === "GraphStore")?.from).toBe("./graph-store-class.ts");
    expect(hasExport(parsed, "alpha", { kind: "function" })).toBe(true);
    expect(hasExport(parsed, "Reader", { kind: "class" })).toBe(true);
    expect(hasExport(parsed, "Options", { kind: "interface" })).toBe(true);
    expect(hasExport(parsed, "Alias", { kind: "type" })).toBe(true);
    expect(hasExport(parsed, "value", { kind: "variable" })).toBe(true);
    expect(exportedNames(parsed)).toEqual([
      "GraphStore",
      "alpha",
      "beta",
      "Reader",
      "Options",
      "Alias",
      "value",
    ]);
    expect(functionDeclarationCount(parsed, "ghost")).toBe(0);
    expect(functionDeclarationCount(parsed, "alpha", { exported: true })).toBe(1);
    expect(functionDeclarationCount(parsed, "beta", { exported: true })).toBe(1);
    expect(functionDeclarations(parsed, { name: "beta" })[0]?.async).toBe(true);
    expect(functionDeclarationCount(parsed, "localHidden", { exported: false })).toBe(1);
    expect(classDeclarations(parsed, { name: "Reader", exported: true })).toHaveLength(1);
    expect(interfaceDeclarations(parsed, { name: "Options", exported: true })).toHaveLength(1);
    expect(typeAliasDeclarations(parsed, { name: "Alias", exported: true })).toHaveLength(1);
    const methods = methodDeclarations(parsed, { name: "read", modifier: "private" });
    expect(methods).toHaveLength(1);
    expect(methods[0]?.parameters.map(parameter => [parameter.name, parameter.typeText, parameter.optional]))
      .toEqual([
        ["execution", "HostExecutionIdentity", false],
        ["flag", "boolean", true],
      ]);
    expect(propertyDeclarations(parsed, { name: "snapshot" })[0]?.modifiers).toContain("private");
    expect(variableDeclarations(parsed, { name: "value" })[0]?.initializerText)
      .toBe("receiptWriteStatement(receipt, replacingRejected)");
    expect(propertyDeclarations(parsed).some(property => property.name === "ghost")).toBe(false);
  });

  it("matches calls, new-expressions, identifiers and property accesses without text false positives", () => {
    const parsed = parseSourceText(`
// createValidatorRegistry([]);
const decoy = 'createValidatorRegistry([]) new GraphStoreFormatError("malformed-row") GRAPH_STORE_TABLES';
const statement = receiptWriteStatement(receipt, replacingRejected);
createValidatorRegistry([]);
new GraphStoreFormatError("malformed-row");
returnValue(() => { created(); });
function f() { return settle(result, completion); }
this.db.query("SELECT 1");
const tables = GRAPH_STORE_TABLES.receipts;
`);
    expect(callsMatching(parsed, {
      callee: "createValidatorRegistry",
      args: [{ kind: "array" }],
      argCount: 1,
    })).toHaveLength(1);
    expect(callsMatching(parsed, {
      callee: "receiptWriteStatement",
      args: ["receipt", "replacingRejected"],
      argCount: 2,
    })).toHaveLength(1);
    expect(callsMatching(parsed, { callee: "settle", args: ["result", "completion"], returned: true }))
      .toHaveLength(1);
    expect(callsMatching(parsed, { callee: "settle", returned: false })).toEqual([]);
    expect(callsMatching(parsed, { calleeName: "query", args: [{ kind: "string", value: "SELECT 1" }] }))
      .toHaveLength(1);
    expect(newExpressions(parsed, {
      callee: "GraphStoreFormatError",
      args: [{ kind: "string", value: "malformed-row" }],
    })).toHaveLength(1);
    expect(newExpressions(parsed, { callee: "OtherError" })).toEqual([]);
    expect(identifiers(parsed, "GRAPH_STORE_TABLES")).toHaveLength(1);
    expect(hasIdentifier(parsed, "ghost")).toBe(false);
    expect(propertyAccesses(parsed, { name: "db", expressionText: "this" })[0]?.text).toBe("this.db");
    expect(propertyAccesses(parsed, { text: "this.db.query" })).toHaveLength(1);
  });

  it("extracts literals, object spreads and type assertions for structural SQL/type guards", () => {
    const parsed = parseSourceText(`
// WHERE graph_id = ? AND control_command IS NOT NULL
const note = "WHERE graph_id = ? AND control_command IS NOT NULL";
const sql = \`SELECT * FROM t \${STOPPING_CONTROL_COMMAND_SQL}\`;
const twice = \`AND command IN (\${STOPPING_CONTROL_COMMAND_SQL}) AND command IN (\${STOPPING_CONTROL_COMMAND_SQL})\`;
function wrap(result: Result, completion: Completion) {
  return { ...result, completion };
}
const annotated: OutcomeGraphState = value;
const casted = raw as unknown as OutcomeGraphState;
`);
    expect(stringLiteralsContaining(parsed, "AND command IN (${STOPPING_CONTROL_COMMAND_SQL})"))
      .toHaveLength(1);
    expect(literalOccurrences(parsed, "AND command IN (${STOPPING_CONTROL_COMMAND_SQL})")).toBe(2);
    expect(literalOccurrences(parsed, "WHERE graph_id = ? AND control_command IS NOT NULL")).toBe(1);
    expect(stringLiterals(parsed).every(literal => !literal.text.includes("// WHERE"))).toBe(true);

    const wrapped = objectLiterals(parsed).filter(literal =>
      literal.isReturned &&
      literal.members.length === 2 &&
      literal.members[0]?.kind === "spread" &&
      literal.members[0].spreadText === "result" &&
      literal.members[1]?.name === "completion"
    );
    expect(wrapped).toHaveLength(1);

    expect(typeAssertions(parsed, { typeIdentifier: "OutcomeGraphState" })).toHaveLength(1);
    expect(typeAssertions(parsed)).toHaveLength(2);
    expect(typeAssertions(parseSourceText("const only: OutcomeGraphState = value;"))).toEqual([]);
  });
});
