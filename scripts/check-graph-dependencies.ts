// ── Retired graph-v2 dependency guard ───────────────────────────────────────
//
// ONE QUESTION, ASKED OF EVERY SOURCE FILE: does any file under `src/` still
// import a retired graph-v2 module? The graph engine v3 (outcome protocol)
// replaced those modules; a reintroduced import would make the migrated surface
// depend on code that no longer exists.
//
// USAGE
//   npm run check:graph-deps
//   node --import tsx scripts/check-graph-dependencies.ts --root <dir>
//
// The report is printed as JSON on stdout. A violating tree exits 1 and names
// each violating import on stderr.

import ts from "typescript";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const RETIRED_GRAPH_MODULES: ReadonlySet<string> = new Set([
  "src/types.engine-v2", "src/types.graph-v2",
  "src/graph/persistence/engine-persistence", "src/graph/persistence/declared-state", "src/graph/persistence/storage-format",
  "src/graph/tools/persisted-state", "src/graph/tools/status-queries", "src/graph/tools/status-render",
]);

export interface GraphDependencyReport {
  sourceFiles: number;
  importSites: number;
  retiredDependencies: string[];
  computedImportsForReview: string[];
}

function sourceFiles(root: string): string[] {
  const src = join(root, "src");
  if (!existsSync(src)) return [];
  const files = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(join(path, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(path, entry.name)] : []);
  return files(src);
}

/** Scan `root`'s `src/**` for imports of retired graph modules. */
export function checkGraphDependencies(root: string = repositoryRoot): GraphDependencyReport {
  const violations: string[] = [];
  const computed: string[] = [];
  let imports = 0;
  const sources = sourceFiles(root);
  for (const path of sources) {
    const reportPath = relative(root, path).replaceAll("\\", "/");
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const check = (specifier: ts.Node | undefined) => {
      if (!specifier) return;
      imports++;
      if (!ts.isStringLiteralLike(specifier)) { computed.push(reportPath + ":" + (source.getLineAndCharacterOfPosition(specifier.pos).line + 1)); return; }
      const text = specifier.text;
      if (!text.startsWith(".")) return;
      const target = relative(root, resolve(dirname(path), text)).replaceAll("\\", "/").replace(/\.[cm]?[jt]sx?$/, "");
      if (RETIRED_GRAPH_MODULES.has(target)) violations.push(reportPath + " -> " + target);
    };
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal);
      else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) check(node.arguments[0]);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return {
    sourceFiles: sources.length,
    importSites: imports,
    retiredDependencies: violations,
    computedImportsForReview: computed,
  };
}

/** `--root <dir>`; anything else is ignored so the default stays the workspace. */
function rootFromArgs(args: readonly string[]): string | undefined {
  const index = args.indexOf("--root");
  if (index === -1) return undefined;
  const value = args[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : resolve(value);
}

if (import.meta.main) {
  const report = checkGraphDependencies(rootFromArgs(process.argv.slice(2)));
  console.log(JSON.stringify(report, null, 2));
  for (const violation of report.retiredDependencies) console.error(`retired graph dependency: ${violation}`);
  if (report.retiredDependencies.length > 0) process.exitCode = 1;
}
