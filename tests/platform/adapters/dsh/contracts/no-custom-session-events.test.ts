/**
 * Guard — rolebox MUST NOT append custom (non-catalog) session event types to
 * the dsh session log.
 *
 * ## Why this guard exists
 *
 * rolebox is a downstream, out-of-repo dsh plugin. rc.6 persistence refuses to
 * interpret a session log that contains an event type outside the harness's own
 * `KNOWN_SESSION_EVENT_TYPES` unless the envelope carries `ignorable: true`
 * (`dsh-session-persistence/lib/index.js:1119`), and there is no public
 * `append()` option to set that marker
 * (`dsh-session/lib/types/types.d.ts:438`). The former `rolebox/active-role`
 * event therefore produced a session the harness could not reload. The
 * remedy moved active-role durability into a rolebox-owned sidecar
 * (`active-role-store.ts`) and forbade rolebox from extending the harness
 * session-event vocabulary. This test is the mechanical enforcement of that
 * boundary — see `docs/dsh-plugin-contract.md` §4.1.1.
 *
 * ## What it scans
 *
 * Every `.ts`/`.tsx` file under `src/platform/adapters/dsh/` plus
 * `src/entries/dsh.ts`. The scan parses each file with the shared TypeScript
 * AST helper and finds session-like append calls: property/element calls of
 * `append`, plus destructured or aliased references derived from a
 * session-like receiver (`const log = ctx.session; log.append(...)`,
 * `const { append: push } = session`). For each call it resolves the first
 * argument as a string literal / substitution-free template literal, a local
 * constant, an imported binding (including aliases), a re-export chain, or an
 * object-property/destructured constant, and asserts membership in
 * `KNOWN_SESSION_EVENT_TYPES` imported from the installed
 * `@deepseek-ai/dsh-session`.
 *
 * A `type` argument that cannot be resolved statically is reported as a
 * violation: the boundary rule admits only catalog-declared types, so a
 * dynamic type cannot be proven safe. Comments are ignored by the parser, and
 * non-session receivers (e.g. `artifacts.append("run.json")`) are ignored.
 *
 * @module
 */

import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { KNOWN_SESSION_EVENT_TYPES } from "@deepseek-ai/dsh-session";
import ts from "typescript";
import {
  callExpressions,
  importedBindings,
  parseSourceText,
  readSource,
  resolveRelativeImport,
  walk,
  type ParsedSource,
} from "../../../../helpers/ast-inspect.ts";
import type { CallInfo } from "../../../../helpers/ast-inspect.ts";

/** Repo root, resolved from this test file (`tests/platform/`). */
const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");

/** Directories scanned recursively for session-event appends. */
const SCAN_DIRS = [join(REPO_ROOT, "src/platform/adapters/dsh")];

/** Individual files scanned in addition to {@link SCAN_DIRS}. */
const SCAN_FILES = [join(REPO_ROOT, "src/entries/dsh.ts")];

/** A detected `.append(type, …)` call whose `type` is not catalog-declared. */
interface Violation {
  file: string;
  line: number;
  receiver: string;
  type: string;
  reason: string;
}

/** One session-like append site the scanner actually found and resolved. */
interface AppendObservation {
  file: string;
  line: number;
  receiver: string;
  type: string;
}

interface ScanResult {
  violations: Violation[];
  observed: AppendObservation[];
}

interface SourceUnit {
  readonly path: string;
  readonly source: ParsedSource;
}

const DYNAMIC_REASON =
  "unresolved/dynamic event type — only catalog-declared types may be written";
const UNRESOLVED_REASON =
  "unresolved constant — only catalog-declared types may be written";
const NON_CATALOG_REASON =
  "type is not in KNOWN_SESSION_EVENT_TYPES (rolebox must not extend the harness event vocabulary)";

/**
 * Recursively list source files under `dir`, skipping `*.test.*` and `*.d.ts`.
 */
function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    if (/\.test\.tsx?$/.test(entry) || entry.endsWith(".d.ts")) continue;
    out.push(full);
  }
  return out;
}

/** All scanned files (recursive dirs + explicit files). */
function scannedFiles(): string[] {
  const files = SCAN_DIRS.flatMap((dir) => (existsSync(dir) ? listSourceFiles(dir) : []));
  for (const file of SCAN_FILES) {
    if (existsSync(file)) files.push(file);
  }
  return files;
}

/** Render violations for an assertion message; empty string when there are none. */
function formatViolations(violations: readonly Violation[]): string {
  if (violations.length === 0) return "";
  return violations
    .map(
      (v) =>
        `  ${relative(REPO_ROOT, v.file)}:${v.line}  ${v.receiver}.append(${JSON.stringify(v.type)})  — ${v.reason}`,
    )
    .join("\n");
}

// ── AST helpers and module loader ───────────────────────────────────────────

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)
  );
}

function propertyNameText(name: ts.Node | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const names: string[] = [];
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) names.push(...boundNames(element.name));
  }
  return names;
}

class SourceLoader {
  private readonly units = new Map<string, SourceUnit>();

  constructor(initial: readonly SourceUnit[] = []) {
    for (const unit of initial) this.units.set(resolve(unit.path), unit);
  }

  unitAt(path: string): SourceUnit | undefined {
    const normalized = resolve(path);
    const existing = this.units.get(normalized);
    if (existing !== undefined) return existing;
    if (!existsSync(normalized)) return undefined;
    try {
      const unit: SourceUnit = { path: normalized, source: readSource(normalized) };
      this.units.set(normalized, unit);
      return unit;
    } catch {
      return undefined;
    }
  }

  resolveModule(fromPath: string, specifier: string): SourceUnit | undefined {
    const base = resolveRelativeImport(specifier, fromPath);
    if (base === undefined) return undefined;
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      join(base, "index.ts"),
      join(base, "index.tsx"),
    ];
    for (const candidate of candidates) {
      const unit = this.unitAt(candidate);
      if (unit !== undefined) return unit;
    }
    return undefined;
  }
}

// ── Constant resolution across imports, aliases, destructuring and re-exports ─

type StringResolution =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "dynamic" }
  | { readonly kind: "unresolved" };

type ExportBinding =
  | { readonly kind: "local"; readonly localName: string }
  | {
    readonly kind: "reexport";
    readonly specifier: string;
    readonly importedName: string;
  };

interface LocalBinding {
  readonly initializer?: ts.Expression;
  readonly destructuredFrom?: {
    readonly expression: ts.Expression;
    readonly keys: readonly string[];
  };
}

interface FileInfo {
  readonly unit: SourceUnit;
  readonly locals: Map<string, LocalBinding>;
  readonly imports: Map<
    string,
    { specifier: string; importedName: string; kind: "default" | "named" | "namespace" }
  >;
  readonly exports: Map<string, ExportBinding>;
  readonly exportAll: string[];
  readonly defaultExport?: ts.Expression;
}

function collectObjectBindings(
  pattern: ts.ObjectBindingPattern,
  expression: ts.Expression,
  keys: readonly string[],
  out: Map<string, LocalBinding>,
): void {
  for (const element of pattern.elements) {
    const key =
      propertyNameText(element.propertyName) ??
      (ts.isIdentifier(element.name) ? element.name.text : undefined);
    if (key === undefined) continue;
    const nextKeys = [...keys, key];
    if (ts.isIdentifier(element.name)) {
      out.set(element.name.text, { destructuredFrom: { expression, keys: nextKeys } });
    } else if (ts.isObjectBindingPattern(element.name)) {
      collectObjectBindings(element.name, expression, nextKeys, out);
    }
  }
}

class EventTypeResolver {
  private readonly fileInfos = new Map<string, FileInfo>();

  constructor(
    private readonly loader: SourceLoader,
    private readonly globals: ReadonlyMap<string, ReadonlySet<string>>,
  ) {}

  private fileInfo(unit: SourceUnit): FileInfo {
    const cached = this.fileInfos.get(unit.path);
    if (cached !== undefined) return cached;

    const locals = new Map<string, LocalBinding>();
    walk(unit.source, (node) => {
      if (!ts.isVariableDeclaration(node)) return;
      if (ts.isIdentifier(node.name)) {
        locals.set(node.name.text, { initializer: node.initializer });
      } else if (ts.isObjectBindingPattern(node.name) && node.initializer !== undefined) {
        collectObjectBindings(node.name, node.initializer, [], locals);
      }
    });

    const imports = new Map<
      string,
      { specifier: string; importedName: string; kind: "default" | "named" | "namespace" }
    >();
    for (const binding of importedBindings(unit.source)) {
      imports.set(binding.localName, {
        specifier: binding.specifier,
        importedName: binding.importedName,
        kind: binding.kind,
      });
    }

    const exports = new Map<string, ExportBinding>();
    const exportAll: string[] = [];
    let defaultExport: ts.Expression | undefined;
    for (const statement of unit.source.sourceFile.statements) {
      if (
        ts.isVariableStatement(statement) &&
        hasModifier(statement, ts.SyntaxKind.ExportKeyword)
      ) {
        for (const declaration of statement.declarationList.declarations) {
          for (const name of boundNames(declaration.name)) {
            exports.set(name, { kind: "local", localName: name });
          }
        }
        continue;
      }
      if (
        (ts.isFunctionDeclaration(statement) ||
          ts.isClassDeclaration(statement) ||
          ts.isEnumDeclaration(statement)) &&
        hasModifier(statement, ts.SyntaxKind.ExportKeyword)
      ) {
        const name = statement.name?.text;
        if (name !== undefined) exports.set(name, { kind: "local", localName: name });
        continue;
      }
      if (ts.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) continue;
        const specifier =
          statement.moduleSpecifier !== undefined &&
            ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined;
        if (statement.exportClause === undefined) {
          if (specifier !== undefined) exportAll.push(specifier);
          continue;
        }
        if (ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            if (element.isTypeOnly) continue;
            const exported = element.name.text;
            const sourceName = (element.propertyName ?? element.name).text;
            exports.set(
              exported,
              specifier !== undefined
                ? { kind: "reexport", specifier, importedName: sourceName }
                : { kind: "local", localName: sourceName },
            );
          }
        }
        continue;
      }
      if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        defaultExport = statement.expression;
      }
    }

    const info: FileInfo = {
      unit,
      locals,
      imports,
      exports,
      exportAll,
      ...(defaultExport === undefined ? {} : { defaultExport }),
    };
    this.fileInfos.set(unit.path, info);
    return info;
  }

  resolveExpression(unit: SourceUnit, expression: ts.Expression): StringResolution {
    const seen = new Set<string>();
    return this.resolveExpressionWith(unit, expression, seen);
  }

  private resolveExpressionWith(
    unit: SourceUnit,
    expression: ts.Expression,
    seen: Set<string>,
  ): StringResolution {
    const expr = unwrapExpression(expression);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { kind: "literal", value: expr.text };
    }
    if (ts.isTemplateExpression(expr)) return { kind: "dynamic" };
    if (ts.isIdentifier(expr)) return this.resolveIdentifier(unit, expr.text, seen);
    if (ts.isPropertyAccessExpression(expr)) {
      const { root, keys } = flattenPropertyAccess(expr);
      return this.resolveProperty(unit, root, keys, seen);
    }
    if (ts.isElementAccessExpression(expr)) {
      const argument = expr.argumentExpression;
      if (argument === undefined) return { kind: "unresolved" };
      const unwrappedArg = unwrapExpression(argument);
      if (ts.isStringLiteral(unwrappedArg) || ts.isNoSubstitutionTemplateLiteral(unwrappedArg)) {
        return this.resolveProperty(unit, expr.expression, [unwrappedArg.text], seen);
      }
      return { kind: "dynamic" };
    }
    return { kind: "dynamic" };
  }

  private resolveIdentifier(
    unit: SourceUnit,
    name: string,
    seen: Set<string>,
  ): StringResolution {
    const key = `${unit.path}#id:${name}`;
    if (seen.has(key)) return { kind: "unresolved" };
    seen.add(key);
    try {
      const info = this.fileInfo(unit);
      if (info.locals.has(name)) {
        const local = info.locals.get(name)!;
        if (local.initializer !== undefined) {
          return this.resolveExpressionWith(unit, local.initializer, seen);
        }
        if (local.destructuredFrom !== undefined) {
          return this.resolveProperty(
            unit,
            local.destructuredFrom.expression,
            local.destructuredFrom.keys,
            seen,
          );
        }
        return { kind: "unresolved" };
      }
      const importInfo = info.imports.get(name);
      if (importInfo !== undefined) {
        if (importInfo.kind === "namespace") return { kind: "unresolved" };
        const target = this.loader.resolveModule(unit.path, importInfo.specifier);
        if (target === undefined) return { kind: "unresolved" };
        if (importInfo.kind === "default") {
          return this.resolveDefaultExportValue(target, seen);
        }
        return this.resolveExportValue(target, importInfo.importedName, seen);
      }
      const values = this.globals.get(name);
      if (values !== undefined && values.size === 1) {
        const [value] = values;
        return value === undefined ? { kind: "unresolved" } : { kind: "literal", value };
      }
      return { kind: "unresolved" };
    } finally {
      seen.delete(key);
    }
  }

  private resolveProperty(
    unit: SourceUnit,
    expression: ts.Expression,
    keys: readonly string[],
    seen: Set<string>,
  ): StringResolution {
    const expressionKey = `${unit.path}#prop:${expression.pos}:${keys.join(".")}`;
    if (seen.has(expressionKey)) return { kind: "unresolved" };
    seen.add(expressionKey);
    try {
      if (keys.length === 0) return this.resolveExpressionWith(unit, expression, seen);
      const unwrapped = unwrapExpression(expression);
      if (ts.isObjectLiteralExpression(unwrapped)) {
        const [head, ...rest] = keys;
        for (const property of unwrapped.properties) {
          if (ts.isPropertyAssignment(property)) {
            if (propertyNameText(property.name) !== head) continue;
            return this.resolveProperty(unit, property.initializer, rest, seen);
          }
          if (ts.isShorthandPropertyAssignment(property)) {
            if (property.name.text !== head) continue;
            if (rest.length > 0) return { kind: "unresolved" };
            return this.resolveIdentifier(unit, property.name.text, seen);
          }
        }
        return { kind: "unresolved" };
      }
      if (ts.isPropertyAccessExpression(unwrapped)) {
        const { root, keys: baseKeys } = flattenPropertyAccess(unwrapped);
        return this.resolveProperty(unit, root, [...baseKeys, ...keys], seen);
      }
      if (ts.isIdentifier(unwrapped)) {
        const name = unwrapped.text;
        const info = this.fileInfo(unit);
        const importInfo = info.imports.get(name);
        if (importInfo !== undefined) {
          const target = this.loader.resolveModule(unit.path, importInfo.specifier);
          if (target === undefined) return { kind: "unresolved" };
          if (importInfo.kind === "namespace") {
            const [head, ...rest] = keys;
            if (head === undefined) return { kind: "unresolved" };
            return this.resolveExportProperty(target, head, rest, seen);
          }
          if (importInfo.kind === "default") {
            return this.resolveDefaultExportProperty(target, keys, seen);
          }
          return this.resolveExportProperty(target, importInfo.importedName, keys, seen);
        }
        const local = info.locals.get(name);
        if (local?.initializer !== undefined) {
          return this.resolveProperty(unit, local.initializer, keys, seen);
        }
        if (local?.destructuredFrom !== undefined) {
          return this.resolveProperty(
            unit,
            local.destructuredFrom.expression,
            [...local.destructuredFrom.keys, ...keys],
            seen,
          );
        }
        return { kind: "unresolved" };
      }
      return { kind: "unresolved" };
    } finally {
      seen.delete(expressionKey);
    }
  }

  private resolveLocalProperty(
    unit: SourceUnit,
    localName: string,
    keys: readonly string[],
    seen: Set<string>,
  ): StringResolution {
    const local = this.fileInfo(unit).locals.get(localName);
    if (local?.initializer !== undefined) {
      return this.resolveProperty(unit, local.initializer, keys, seen);
    }
    if (local?.destructuredFrom !== undefined) {
      return this.resolveProperty(
        unit,
        local.destructuredFrom.expression,
        [...local.destructuredFrom.keys, ...keys],
        seen,
      );
    }
    return { kind: "unresolved" };
  }

  private resolveExportValue(
    unit: SourceUnit,
    name: string,
    seen: Set<string>,
  ): StringResolution {
    const key = `${unit.path}#export:${name}`;
    if (seen.has(key)) return { kind: "unresolved" };
    seen.add(key);
    try {
      if (name === "default") return this.resolveDefaultExportValue(unit, seen);
      const info = this.fileInfo(unit);
      const binding = info.exports.get(name);
      if (binding !== undefined) {
        if (binding.kind === "local") {
          return this.resolveIdentifier(unit, binding.localName, seen);
        }
        const target = this.loader.resolveModule(unit.path, binding.specifier);
        if (target === undefined) return { kind: "unresolved" };
        if (binding.importedName === "default") {
          return this.resolveDefaultExportValue(target, seen);
        }
        return this.resolveExportValue(target, binding.importedName, seen);
      }
      for (const specifier of info.exportAll) {
        const target = this.loader.resolveModule(unit.path, specifier);
        if (target === undefined) continue;
        if (!this.exportsName(target, name, new Set())) continue;
        return this.resolveExportValue(target, name, seen);
      }
      return { kind: "unresolved" };
    } finally {
      seen.delete(key);
    }
  }

  private resolveDefaultExportValue(unit: SourceUnit, seen: Set<string>): StringResolution {
    const key = `${unit.path}#default`;
    if (seen.has(key)) return { kind: "unresolved" };
    seen.add(key);
    try {
      const info = this.fileInfo(unit);
      if (info.exports.has("default")) return this.resolveExportValue(unit, "default", seen);
      if (info.defaultExport !== undefined) {
        return this.resolveExpressionWith(unit, info.defaultExport, seen);
      }
      return { kind: "unresolved" };
    } finally {
      seen.delete(key);
    }
  }

  private resolveExportProperty(
    unit: SourceUnit,
    name: string,
    keys: readonly string[],
    seen: Set<string>,
  ): StringResolution {
    const key = `${unit.path}#exportProp:${name}:${keys.join(".")}`;
    if (seen.has(key)) return { kind: "unresolved" };
    seen.add(key);
    try {
      const info = this.fileInfo(unit);
      const binding = info.exports.get(name);
      if (binding !== undefined) {
        if (binding.kind === "local") {
          return this.resolveLocalProperty(unit, binding.localName, keys, seen);
        }
        const target = this.loader.resolveModule(unit.path, binding.specifier);
        if (target === undefined) return { kind: "unresolved" };
        if (binding.importedName === "default") {
          return this.resolveDefaultExportProperty(target, keys, seen);
        }
        return this.resolveExportProperty(target, binding.importedName, keys, seen);
      }
      for (const specifier of info.exportAll) {
        const target = this.loader.resolveModule(unit.path, specifier);
        if (target === undefined) continue;
        if (!this.exportsName(target, name, new Set())) continue;
        return this.resolveExportProperty(target, name, keys, seen);
      }
      if (name === "default") {
        return this.resolveDefaultExportProperty(unit, keys, seen);
      }
      return { kind: "unresolved" };
    } finally {
      seen.delete(key);
    }
  }

  private resolveDefaultExportProperty(
    unit: SourceUnit,
    keys: readonly string[],
    seen: Set<string>,
  ): StringResolution {
    const info = this.fileInfo(unit);
    if (info.exports.has("default")) {
      return this.resolveExportProperty(unit, "default", keys, seen);
    }
    if (info.defaultExport !== undefined) {
      return this.resolveProperty(unit, info.defaultExport, keys, seen);
    }
    return { kind: "unresolved" };
  }

  private exportsName(unit: SourceUnit, name: string, visited: Set<string>): boolean {
    const key = `${unit.path}#has:${name}`;
    if (visited.has(key)) return false;
    visited.add(key);
    const info = this.fileInfo(unit);
    if (info.exports.has(name)) return true;
    if (name === "default" && info.defaultExport !== undefined) return true;
    for (const specifier of info.exportAll) {
      const target = this.loader.resolveModule(unit.path, specifier);
      if (target !== undefined && this.exportsName(target, name, visited)) return true;
    }
    return false;
  }
}

function flattenPropertyAccess(expression: ts.PropertyAccessExpression): {
  root: ts.Expression;
  keys: string[];
} {
  const keys: string[] = [];
  let current: ts.Expression = expression;
  while (ts.isPropertyAccessExpression(current)) {
    keys.unshift(current.name.text);
    current = current.expression;
  }
  return { root: unwrapExpression(current), keys };
}

// ── Session receiver detection (aliases + destructured append) ──────────────

function isSessionLikeName(name: string): boolean {
  return /session/i.test(name);
}

function isSessionLikeExpression(
  expression: ts.Expression,
  sessionAliases: ReadonlySet<string>,
): boolean {
  const expr = unwrapExpression(expression);
  if (ts.isIdentifier(expr)) {
    return isSessionLikeName(expr.text) || sessionAliases.has(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return isSessionLikeName(expr.name.text);
  }
  if (ts.isElementAccessExpression(expr)) {
    const argument = expr.argumentExpression;
    if (argument !== undefined) {
      const unwrappedArg = unwrapExpression(argument);
      if (
        (ts.isStringLiteral(unwrappedArg) || ts.isNoSubstitutionTemplateLiteral(unwrappedArg)) &&
        isSessionLikeName(unwrappedArg.text)
      ) {
        return true;
      }
    }
    return isSessionLikeExpression(expr.expression, sessionAliases);
  }
  if (ts.isCallExpression(expr)) {
    const callee = unwrapExpression(expr.expression);
    if (ts.isIdentifier(callee)) return isSessionLikeName(callee.text);
    if (ts.isPropertyAccessExpression(callee)) return isSessionLikeName(callee.name.text);
  }
  return false;
}

function isAppendMemberOfSession(
  expression: ts.Expression,
  sessionAliases: ReadonlySet<string>,
): boolean {
  const expr = unwrapExpression(expression);
  return (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "append" &&
    isSessionLikeExpression(expr.expression, sessionAliases)
  );
}

function labelOf(expression: ts.Expression, unit: SourceUnit): string {
  return expression.getText(unit.source.sourceFile).replace(/\s+/g, "");
}

interface ReceiverAliases {
  readonly sessionAliases: ReadonlySet<string>;
  readonly appendAliases: ReadonlyMap<string, string>;
}

function collectReceiverAliases(unit: SourceUnit): ReceiverAliases {
  const sessionAliases = new Set<string>();
  const appendAliases = new Map<string, string>();
  const declarations: ts.VariableDeclaration[] = [];
  walk(unit.source, (node) => {
    if (ts.isVariableDeclaration(node)) declarations.push(node);
  });

  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      const initializer = declaration.initializer;
      if (initializer === undefined) continue;
      const sourceIsSession = isSessionLikeExpression(initializer, sessionAliases);
      if (ts.isIdentifier(declaration.name)) {
        const local = declaration.name.text;
        if (!sessionAliases.has(local) && sourceIsSession) {
          sessionAliases.add(local);
          changed = true;
        }
        if (!appendAliases.has(local)) {
          if (isAppendMemberOfSession(initializer, sessionAliases)) {
            const target = unwrapExpression(initializer) as ts.PropertyAccessExpression;
            appendAliases.set(local, labelOf(target.expression, unit));
            changed = true;
          } else {
            const unwrapped = unwrapExpression(initializer);
            if (ts.isIdentifier(unwrapped) && appendAliases.has(unwrapped.text)) {
              appendAliases.set(local, appendAliases.get(unwrapped.text)!);
              changed = true;
            }
          }
        }
      } else if (ts.isObjectBindingPattern(declaration.name)) {
        for (const element of declaration.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          const local = element.name.text;
          const key = propertyNameText(element.propertyName) ?? local;
          if (key === undefined) continue;
          if (isSessionLikeName(key) && !sessionAliases.has(local)) {
            sessionAliases.add(local);
            changed = true;
          }
          if (sourceIsSession && key === "append" && !appendAliases.has(local)) {
            appendAliases.set(local, labelOf(initializer, unit));
            changed = true;
          }
        }
      }
    }
  }
  return { sessionAliases, appendAliases };
}

function asSessionAppendCall(
  unit: SourceUnit,
  call: CallInfo,
  aliases: ReceiverAliases,
): { receiver: string } | undefined {
  const expression = call.node.expression;
  if (ts.isPropertyAccessExpression(expression)) {
    if (expression.name.text !== "append") return undefined;
    if (!isSessionLikeExpression(expression.expression, aliases.sessionAliases)) return undefined;
    return { receiver: labelOf(expression.expression, unit) };
  }
  if (ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression;
    if (argument === undefined) return undefined;
    const unwrappedArg = unwrapExpression(argument);
    if (
      !(ts.isStringLiteral(unwrappedArg) || ts.isNoSubstitutionTemplateLiteral(unwrappedArg)) ||
      unwrappedArg.text !== "append"
    ) {
      return undefined;
    }
    if (!isSessionLikeExpression(expression.expression, aliases.sessionAliases)) return undefined;
    return { receiver: labelOf(expression.expression, unit) };
  }
  if (ts.isIdentifier(expression)) {
    const receiver = aliases.appendAliases.get(expression.text);
    if (receiver !== undefined) return { receiver };
  }
  return undefined;
}

// ── Scan ────────────────────────────────────────────────────────────────────

function collectGlobalConstants(units: readonly SourceUnit[]): Map<string, Set<string>> {
  const globals = new Map<string, Set<string>>();
  for (const unit of units) {
    walk(unit.source, (node) => {
      if (
        !ts.isVariableDeclaration(node) ||
        !ts.isIdentifier(node.name) ||
        node.initializer === undefined
      ) {
        return;
      }
      const expr = unwrapExpression(node.initializer);
      if (!ts.isStringLiteral(expr) && !ts.isNoSubstitutionTemplateLiteral(expr)) return;
      const values = globals.get(node.name.text) ?? new Set<string>();
      values.add(expr.text);
      globals.set(node.name.text, values);
    });
  }
  return globals;
}

function scanUnit(
  unit: SourceUnit,
  resolver: EventTypeResolver,
  result: ScanResult,
): void {
  const aliases = collectReceiverAliases(unit);
  for (const call of callExpressions(unit.source)) {
    const sessionAppend = asSessionAppendCall(unit, call, aliases);
    if (sessionAppend === undefined) continue;

    const firstArg = call.node.arguments[0];
    const record = (type: string): void => {
      result.observed.push({
        file: unit.path,
        line: call.line,
        receiver: sessionAppend.receiver,
        type,
      });
    };

    if (firstArg === undefined) {
      record("<empty>");
      result.violations.push({
        file: unit.path,
        line: call.line,
        receiver: sessionAppend.receiver,
        type: "<empty>",
        reason: DYNAMIC_REASON,
      });
      continue;
    }
    if (ts.isSpreadElement(firstArg)) {
      const type = firstArg.getText(unit.source.sourceFile).trim();
      record(type);
      result.violations.push({
        file: unit.path,
        line: call.line,
        receiver: sessionAppend.receiver,
        type,
        reason: DYNAMIC_REASON,
      });
      continue;
    }
    const argText = firstArg.getText(unit.source.sourceFile).trim();
    const resolution = resolver.resolveExpression(unit, firstArg);
    if (resolution.kind === "literal") {
      record(resolution.value);
      if (!KNOWN_SESSION_EVENT_TYPES.has(resolution.value)) {
        result.violations.push({
          file: unit.path,
          line: call.line,
          receiver: sessionAppend.receiver,
          type: resolution.value,
          reason: NON_CATALOG_REASON,
        });
      }
      continue;
    }
    const type = argText === "" ? "<empty>" : argText;
    record(type);
    result.violations.push({
      file: unit.path,
      line: call.line,
      receiver: sessionAppend.receiver,
      type,
      reason: resolution.kind === "dynamic" ? DYNAMIC_REASON : UNRESOLVED_REASON,
    });
  }
}

function scanUnits(units: readonly SourceUnit[]): ScanResult {
  const loader = new SourceLoader(units);
  const resolver = new EventTypeResolver(loader, collectGlobalConstants(units));
  const result: ScanResult = { violations: [], observed: [] };
  for (const unit of units) {
    scanUnit(unit, resolver, result);
  }
  return result;
}

function scanRealTree(): ScanResult {
  const files = scannedFiles();
  // Vacuity guard: fail loudly if the scan roots move instead of passing on
  // an empty file set.
  expect(files.length).toBeGreaterThan(0);
  expect(files.some((f) => f.endsWith(join("adapters", "dsh", "session", "session.ts")))).toBe(true);
  expect(files.some((f) => f.endsWith("dsh.ts"))).toBe(true);
  const units = files.map((file) => ({ path: file, source: readSource(file) }));
  return scanUnits(units);
}

function scanSynthetic(files: Record<string, string>): ScanResult {
  const root = resolve("/virtual-rolebox-session-events");
  const units = Object.entries(files).map(([name, text]) => {
    const path = resolve(root, name);
    return { path, source: parseSourceText(text, path) };
  });
  return scanUnits(units);
}

describe("dsh session-event write boundary", () => {
  it("no rolebox source appends a non-catalog session event type", () => {
    const result = scanRealTree();
    expect(formatViolations(result.violations)).toBe("");
    // Positive control: the scan actually observes the real catalog-only
    // session append site (submission repair writes user/message).
    const repairSite = result.observed.find((site) =>
      site.file.endsWith(join("execution", "outcome-submission-repair.ts"))
    );
    expect(repairSite).toBeDefined();
    expect(repairSite!.type).toBe("user/message");
    expect(KNOWN_SESSION_EVENT_TYPES.has(repairSite!.type)).toBe(true);
  });

  describe("scanner controls", () => {
    it("flags custom literals, interpolation and empty appends while ignoring comments and non-session receivers", () => {
      const clean = scanSynthetic({
        "main.ts": `
          // session.append("rolebox/decoy", {})
          const note = 'session.append("rolebox/decoy")';
          artifacts.append("rolebox/custom", {});
          agent.session.append("user/message", {});
          agent.session.append(\`todo/write\`, {});
        `,
      });
      expect(clean.violations).toEqual([]);
      expect(clean.observed.map((site) => site.type)).toEqual(["user/message", "todo/write"]);

      const flagged = scanSynthetic({
        "main.ts": `
          session.append("rolebox/custom", {});
          agent.session.append(\`rolebox/\${kind}\`, {});
          ctx.sessions.append();
        `,
      });
      expect(flagged.violations.map((violation) => [violation.type, violation.reason])).toEqual([
        ["rolebox/custom", NON_CATALOG_REASON],
        ["\`rolebox/\${kind}\`", DYNAMIC_REASON],
        ["<empty>", DYNAMIC_REASON],
      ]);
    });

    it("resolves constants through aliases, import aliases, re-exports, namespace/object members and destructuring", () => {
      const result = scanSynthetic({
        "events.ts": `
          export const CUSTOM_EVENT = "rolebox/from-events";
          export const KNOWN_EVENT = "user/message";
        `,
        "barrel.ts": `
          export { CUSTOM_EVENT as REEXPORTED_CUSTOM } from "./events.ts";
          export * from "./events.ts";
        `,
        "container.ts": `
          export const EVENT_BAG = { ALIAS: "rolebox/from-object" } as const;
        `,
        "main.ts": `
          import { CUSTOM_EVENT as IMPORT_ALIAS, KNOWN_EVENT } from "./events.ts";
          import { REEXPORTED_CUSTOM } from "./barrel.ts";
          import { EVENT_BAG } from "./container.ts";
          import * as events from "./barrel.ts";
          const LOCAL = "rolebox/local";
          const ALIAS = LOCAL;
          const { ALIAS: DESTRUCTURED } = EVENT_BAG;
          session.append(LOCAL, {});
          session.append(ALIAS, {});
          session.append(IMPORT_ALIAS, {});
          session.append(REEXPORTED_CUSTOM, {});
          session.append(EVENT_BAG.ALIAS, {});
          session.append(DESTRUCTURED, {});
          session.append(events.CUSTOM_EVENT, {});
          session.append(KNOWN_EVENT, {});
        `,
      });
      expect(result.violations.map((violation) => violation.type)).toEqual([
        "rolebox/local",
        "rolebox/local",
        "rolebox/from-events",
        "rolebox/from-events",
        "rolebox/from-object",
        "rolebox/from-object",
        "rolebox/from-events",
      ]);
      expect(result.violations.every((violation) => violation.reason === NON_CATALOG_REASON)).toBe(true);
      expect(result.observed.filter((site) => site.type === "user/message")).toHaveLength(1);
    });

    it("reports unresolved constants and dynamic call results as violations", () => {
      const result = scanSynthetic({
        "main.ts": `
          session.append(UNKNOWN_CONSTANT, {});
          session.append(computeType(), {});
        `,
      });
      expect(result.violations.map((violation) => [violation.type, violation.reason])).toEqual([
        ["UNKNOWN_CONSTANT", UNRESOLVED_REASON],
        ["computeType()", DYNAMIC_REASON],
      ]);
    });

    it("follows receiver aliases, destructured session aliases and aliased/destructured append references", () => {
      const result = scanSynthetic({
        "main.ts": `
          const log = ctx.session;
          log.append("rolebox/alias", {});
          const { session: renamed } = ctx;
          renamed.append("rolebox/destructured", {});
          const { append: push } = agent.session;
          push("rolebox/push", {});
          const direct = ctx.session.append;
          direct("rolebox/ref", {});
          ctx["session"]["append"]("rolebox/element", {});
          const artifacts = { append(_value: string) {} };
          const { append: appendArtifact } = artifacts;
          appendArtifact("rolebox/not-session");
        `,
      });
      expect(result.violations.map((violation) => violation.type)).toEqual([
        "rolebox/alias",
        "rolebox/destructured",
        "rolebox/push",
        "rolebox/ref",
        "rolebox/element",
      ]);
      expect(result.violations[2]!.receiver).toBe("agent.session");
      expect(result.violations.every((violation) => violation.reason === NON_CATALOG_REASON)).toBe(true);
    });
  });
});
