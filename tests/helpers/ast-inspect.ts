/**
 * Shared TypeScript-AST inspection helpers for source/architecture guards.
 *
 * Tests that guard module boundaries, extracted-module ownership or shipped
 * wiring must inspect declarations, imports, exports, calls and literals
 * through a real parser rather than fragile text/regex scans over raw files.
 * This module wraps the repository's existing `typescript` dependency in small,
 * side-effect-free query primitives; callers keep ownership of the invariant
 * and its assertions.
 *
 * @module
 */
import { readFileSync } from "node:fs";
import { dirname, normalize, resolve } from "node:path";
import ts from "typescript";

// ── Parsing ─────────────────────────────────────────────────────────────────

export interface ParsedSource {
  readonly fileName: string;
  readonly text: string;
  readonly sourceFile: ts.SourceFile;
}

function scriptKindOf(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (fileName.endsWith(".js") || fileName.endsWith(".mjs") || fileName.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

/** Parse already-loaded source text into a reusable inspection unit. */
export function parseSourceText(text: string, fileName = "source.ts"): ParsedSource {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(fileName),
  );
  return { fileName, text, sourceFile };
}

/** Read and parse one source file. The path is retained for import resolution. */
export function readSource(fileName: string): ParsedSource {
  return parseSourceText(readFileSync(fileName, "utf8"), fileName);
}

/** Depth-first traversal over a parsed source file (or any sub-node). */
export function walk(root: ts.Node | ParsedSource, visit: (node: ts.Node) => void): void {
  const start = "sourceFile" in root ? root.sourceFile : root;
  const visitNode = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, visitNode);
  };
  visitNode(start);
}

/** Collect every node matching `predicate`. */
export function findNodes(
  source: ParsedSource,
  predicate: (node: ts.Node) => boolean,
): ts.Node[] {
  const found: ts.Node[] = [];
  walk(source, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

function lineOf(source: ParsedSource, node: ts.Node): number {
  return source.sourceFile.getLineAndCharacterOfPosition(node.getStart(source.sourceFile)).line + 1;
}

const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed, removeComments: true });

function printNode(
  source: ParsedSource,
  node: ts.Node,
  hint: ts.EmitHint = ts.EmitHint.Unspecified,
): string {
  return printer.printNode(hint, node, source.sourceFile).trim();
}

function printExpression(source: ParsedSource, node: ts.Expression): string {
  return printNode(source, node, ts.EmitHint.Expression);
}

function printType(source: ParsedSource, node: ts.TypeNode): string {
  return printNode(source, node, ts.EmitHint.Unspecified);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return modifierKinds(node).some((modifier) => modifier.kind === kind);
}

function modifierKinds(node: ts.Node): readonly ts.ModifierLike[] {
  return ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
}

// ── Shared matching ─────────────────────────────────────────────────────────

export type TextMatcher = string | RegExp | ((value: string) => boolean);

function matchesText(matcher: TextMatcher, value: string): boolean {
  if (typeof matcher === "string") return value === matcher;
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(value);
  }
  return matcher(value);
}

// ── Imports and re-exports ──────────────────────────────────────────────────

export type ImportKind =
  | "import"
  | "side-effect-import"
  | "re-export"
  | "dynamic-import"
  | "require";

export interface ImportOptions {
  readonly includeImports?: boolean;
  readonly includeSideEffectImports?: boolean;
  readonly includeReexports?: boolean;
  readonly includeDynamicImports?: boolean;
  readonly includeRequires?: boolean;
}

export interface ImportReference {
  readonly specifier: string;
  readonly kind: ImportKind;
  readonly typeOnly: boolean;
  readonly line: number;
}

export interface ResolvedImportReference extends ImportReference {
  readonly resolvedPath: string | undefined;
}

export interface ImportedBinding {
  readonly specifier: string;
  readonly importedName: string;
  readonly localName: string;
  readonly kind: "default" | "named" | "namespace";
  readonly typeOnly: boolean;
  readonly line: number;
}

const DEFAULT_IMPORT_OPTIONS: Required<ImportOptions> = Object.freeze({
  includeImports: true,
  includeSideEffectImports: true,
  includeReexports: true,
  includeDynamicImports: true,
  includeRequires: true,
});

function importReferenceFor(node: ts.Node, source: ParsedSource): ImportReference[] {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    const typeOnly = node.importClause?.isTypeOnly ?? false;
    const kind: ImportKind = node.importClause === undefined ? "side-effect-import" : "import";
    return [{
      specifier: node.moduleSpecifier.text,
      kind,
      typeOnly,
      line: lineOf(source, node),
    }];
  }
  if (
    ts.isExportDeclaration(node) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return [{
      specifier: node.moduleSpecifier.text,
      kind: "re-export",
      typeOnly: node.isTypeOnly,
      line: lineOf(source, node),
    }];
  }
  if (ts.isCallExpression(node)) {
    const literalArgument = node.arguments[0];
    if (
      literalArgument !== undefined &&
      (ts.isStringLiteral(literalArgument) || ts.isNoSubstitutionTemplateLiteral(literalArgument))
    ) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        return [{
          specifier: literalArgument.text,
          kind: "dynamic-import",
          typeOnly: false,
          line: lineOf(source, node),
        }];
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        return [{
          specifier: literalArgument.text,
          kind: "require",
          typeOnly: false,
          line: lineOf(source, node),
        }];
      }
    }
  }
  return [];
}

/** Every module reference in source order: static imports, re-exports, dynamic imports and requires. */
export function importReferences(
  source: ParsedSource,
  options: ImportOptions = {},
): ImportReference[] {
  const resolvedOptions = { ...DEFAULT_IMPORT_OPTIONS, ...options };
  const references: ImportReference[] = [];
  walk(source, (node) => {
    for (const reference of importReferenceFor(node, source)) {
      const enabled =
        (reference.kind === "import" && resolvedOptions.includeImports) ||
        (reference.kind === "side-effect-import" && resolvedOptions.includeSideEffectImports) ||
        (reference.kind === "re-export" && resolvedOptions.includeReexports) ||
        (reference.kind === "dynamic-import" && resolvedOptions.includeDynamicImports) ||
        (reference.kind === "require" && resolvedOptions.includeRequires);
      if (enabled) references.push(reference);
    }
  });
  return references;
}

/** Convenience: the specifiers of every module reference. */
export function importSpecifiers(
  source: ParsedSource,
  options?: ImportOptions,
): string[] {
  return importReferences(source, options).map((reference) => reference.specifier);
}

/** Imported local bindings (default, named and namespace), excluding side-effect imports. */
export function importedBindings(source: ParsedSource): ImportedBinding[] {
  const bindings: ImportedBinding[] = [];
  walk(source, (node) => {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      node.importClause === undefined
    ) {
      return;
    }
    const specifier = node.moduleSpecifier.text;
    const clause = node.importClause;
    const line = lineOf(source, node);
    if (clause.name !== undefined) {
      bindings.push({
        specifier,
        importedName: "default",
        localName: clause.name.text,
        kind: "default",
        typeOnly: clause.isTypeOnly,
        line,
      });
    }
    const named = clause.namedBindings;
    if (named === undefined) return;
    if (ts.isNamespaceImport(named)) {
      bindings.push({
        specifier,
        importedName: "*",
        localName: named.name.text,
        kind: "namespace",
        typeOnly: clause.isTypeOnly,
        line,
      });
      return;
    }
    for (const element of named.elements) {
      bindings.push({
        specifier,
        importedName: (element.propertyName ?? element.name).text,
        localName: element.name.text,
        kind: "named",
        typeOnly: clause.isTypeOnly || element.isTypeOnly,
        line: lineOf(source, element),
      });
    }
  });
  return bindings;
}

/** Module references whose specifier matches `matcher`. */
export function forbiddenImports(
  source: ParsedSource,
  matcher: TextMatcher,
  options?: ImportOptions,
): ImportReference[] {
  return importReferences(source, options).filter((reference) =>
    matchesText(matcher, reference.specifier)
  );
}

/** Whether any module reference's specifier matches `matcher`. */
export function hasImport(
  source: ParsedSource,
  matcher: TextMatcher,
  options?: ImportOptions,
): boolean {
  return forbiddenImports(source, matcher, options).length > 0;
}

/** Resolve a relative module specifier against the source file's path. */
export function resolveRelativeImport(specifier: string, fromFileName: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  return normalize(resolve(dirname(fromFileName), specifier));
}

/** Module references with their normalized absolute target path when relative. */
export function resolvedImportReferences(
  source: ParsedSource,
  options?: ImportOptions,
): ResolvedImportReference[] {
  return importReferences(source, options).map((reference) => ({
    ...reference,
    resolvedPath: resolveRelativeImport(reference.specifier, source.fileName),
  }));
}

function normalizedPathSet(targetPaths: string | readonly string[]): Set<string> {
  const list = typeof targetPaths === "string" ? [targetPaths] : targetPaths;
  return new Set(list.map((target) => normalize(resolve(target))));
}

/** Relative imports from `source` that resolve to one of the forbidden target paths. */
export function importsResolvingTo(
  source: ParsedSource,
  targetPaths: string | readonly string[],
  options?: ImportOptions,
): ResolvedImportReference[] {
  const targets = normalizedPathSet(targetPaths);
  return resolvedImportReferences(source, options).filter(
    (reference) => reference.resolvedPath !== undefined && targets.has(reference.resolvedPath),
  );
}

/** Whether `source` has a relative import resolving to `targetPath`. */
export function hasImportResolvingTo(
  source: ParsedSource,
  targetPath: string,
  options?: ImportOptions,
): boolean {
  return importsResolvingTo(source, targetPath, options).length > 0;
}

// ── Exports ─────────────────────────────────────────────────────────────────

export type ExportKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "namespace"
  | "variable"
  | "named"
  | "default"
  | "all";

export interface ExportInfo {
  readonly name: string;
  readonly kind: ExportKind;
  readonly typeOnly: boolean;
  readonly from: string | undefined;
  readonly line: number;
}

function bindingNamesOf(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const names: string[] = [];
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      names.push(...bindingNamesOf(element.name));
    } else if (ts.isOmittedExpression(element)) {
      continue;
    }
  }
  return names;
}

function declarationNameText(name: ts.DeclarationName | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

/** Top-level exports in declaration order (one entry per exported name/specifier). */
export function exportsOf(source: ParsedSource): ExportInfo[] {
  const exports: ExportInfo[] = [];
  for (const statement of source.sourceFile.statements) {
    const line = lineOf(source, statement);
    if (ts.isFunctionDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      const name = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
        ? "default"
        : statement.name?.text ?? "default";
      exports.push({ name, kind: "function", typeOnly: false, from: undefined, line });
      continue;
    }
    if (ts.isClassDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      const name = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
        ? "default"
        : statement.name?.text ?? "default";
      exports.push({ name, kind: "class", typeOnly: false, from: undefined, line });
      continue;
    }
    if (ts.isInterfaceDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      exports.push({
        name: statement.name.text,
        kind: "interface",
        typeOnly: true,
        from: undefined,
        line,
      });
      continue;
    }
    if (ts.isTypeAliasDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      exports.push({
        name: statement.name.text,
        kind: "type",
        typeOnly: true,
        from: undefined,
        line,
      });
      continue;
    }
    if (ts.isEnumDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      exports.push({
        name: statement.name.text,
        kind: "enum",
        typeOnly: false,
        from: undefined,
        line,
      });
      continue;
    }
    if (ts.isModuleDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      exports.push({
        name: declarationNameText(statement.name) ?? statement.name.getText(source.sourceFile),
        kind: "namespace",
        typeOnly: false,
        from: undefined,
        line,
      });
      continue;
    }
    if (ts.isVariableStatement(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNamesOf(declaration.name)) {
          exports.push({
            name,
            kind: "variable",
            typeOnly: false,
            from: undefined,
            line: lineOf(source, declaration),
          });
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
      if (statement.exportClause === undefined) {
        exports.push({
          name: "*",
          kind: "all",
          typeOnly: statement.isTypeOnly,
          from,
          line,
        });
        continue;
      }
      if (ts.isNamespaceExport(statement.exportClause)) {
        exports.push({
          name: statement.exportClause.name.text,
          kind: "namespace",
          typeOnly: statement.isTypeOnly,
          from,
          line,
        });
        continue;
      }
      if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          exports.push({
            name: element.name.text,
            kind: "named",
            typeOnly: statement.isTypeOnly || element.isTypeOnly,
            from,
            line: lineOf(source, element),
          });
        }
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      exports.push({
        name: statement.isExportEquals ? "export=" : "default",
        kind: "default",
        typeOnly: false,
        from: undefined,
        line,
      });
    }
  }
  return exports;
}

/** Unique exported names in declaration order. */
export function exportedNames(source: ParsedSource): string[] {
  return [...new Set(exportsOf(source).map((entry) => entry.name))];
}

export interface ExportFilter {
  readonly kind?: ExportKind | readonly ExportKind[];
  readonly includeTypeOnly?: boolean;
}

/** Whether the source exports `name` (optionally narrowed by export kind). */
export function hasExport(
  source: ParsedSource,
  name: string,
  filter: ExportFilter = {},
): boolean {
  const kinds = filter.kind === undefined
    ? undefined
    : new Set(Array.isArray(filter.kind) ? filter.kind : [filter.kind]);
  return exportsOf(source).some((entry) =>
    entry.name === name &&
    (filter.includeTypeOnly !== false || !entry.typeOnly) &&
    (kinds === undefined || kinds.has(entry.kind))
  );
}

// ── Declarations ────────────────────────────────────────────────────────────

export interface ParameterInfo {
  readonly name: string;
  readonly typeText: string | undefined;
  readonly optional: boolean;
  readonly rest: boolean;
  readonly text: string;
  readonly line: number;
}

function parameterInfo(source: ParsedSource, parameter: ts.ParameterDeclaration): ParameterInfo {
  return {
    name: ts.isIdentifier(parameter.name) ? parameter.name.text : printNode(source, parameter.name),
    typeText: parameter.type === undefined ? undefined : printType(source, parameter.type),
    optional: parameter.questionToken !== undefined,
    rest: parameter.dotDotDotToken !== undefined,
    text: printNode(source, parameter),
    line: lineOf(source, parameter),
  };
}

export interface FunctionInfo {
  readonly name: string | undefined;
  readonly exported: boolean;
  readonly async: boolean;
  readonly generator: boolean;
  readonly hasBody: boolean;
  readonly typeParameters: readonly string[];
  readonly parameters: readonly ParameterInfo[];
  readonly line: number;
}

export interface FunctionFilter {
  readonly name?: string;
  readonly exported?: boolean;
  readonly hasBody?: boolean;
}

/** Function declarations (including overload signatures and non-exported locals). */
export function functionDeclarations(
  source: ParsedSource,
  filter: FunctionFilter = {},
): FunctionInfo[] {
  const functions: FunctionInfo[] = [];
  walk(source, (node) => {
    if (!ts.isFunctionDeclaration(node)) return;
    const info: FunctionInfo = {
      name: node.name?.text,
      exported: hasModifier(node, ts.SyntaxKind.ExportKeyword),
      async: hasModifier(node, ts.SyntaxKind.AsyncKeyword),
      generator: node.asteriskToken !== undefined,
      hasBody: node.body !== undefined,
      typeParameters: (node.typeParameters ?? []).map((parameter) =>
        printNode(source, parameter)
      ),
      parameters: (node.parameters ?? []).map((parameter) =>
        parameterInfo(source, parameter)
      ),
      line: lineOf(source, node),
    };
    if (filter.name !== undefined && info.name !== filter.name) return;
    if (filter.exported !== undefined && info.exported !== filter.exported) return;
    if (filter.hasBody !== undefined && info.hasBody !== filter.hasBody) return;
    functions.push(info);
  });
  return functions;
}

/** Count function declarations with `name`, optionally filtered by exported/body. */
export function functionDeclarationCount(
  source: ParsedSource,
  name: string,
  filter: Omit<FunctionFilter, "name"> = {},
): number {
  return functionDeclarations(source, { ...filter, name }).length;
}

export interface ClassInfo {
  readonly name: string | undefined;
  readonly exported: boolean;
  readonly abstract: boolean;
  readonly line: number;
}

export interface ClassFilter {
  readonly name?: string;
  readonly exported?: boolean;
}

/** Class declarations anywhere in the file. */
export function classDeclarations(
  source: ParsedSource,
  filter: ClassFilter = {},
): ClassInfo[] {
  const classes: ClassInfo[] = [];
  walk(source, (node) => {
    if (!ts.isClassDeclaration(node)) return;
    const info: ClassInfo = {
      name: node.name?.text,
      exported: hasModifier(node, ts.SyntaxKind.ExportKeyword),
      abstract: hasModifier(node, ts.SyntaxKind.AbstractKeyword),
      line: lineOf(source, node),
    };
    if (filter.name !== undefined && info.name !== filter.name) return;
    if (filter.exported !== undefined && info.exported !== filter.exported) return;
    classes.push(info);
  });
  return classes;
}

export interface InterfaceInfo {
  readonly name: string;
  readonly exported: boolean;
  readonly line: number;
}

export interface InterfaceFilter {
  readonly name?: string;
  readonly exported?: boolean;
}

/** Interface declarations anywhere in the file. */
export function interfaceDeclarations(
  source: ParsedSource,
  filter: InterfaceFilter = {},
): InterfaceInfo[] {
  const interfaces: InterfaceInfo[] = [];
  walk(source, (node) => {
    if (!ts.isInterfaceDeclaration(node)) return;
    const info: InterfaceInfo = {
      name: node.name.text,
      exported: hasModifier(node, ts.SyntaxKind.ExportKeyword),
      line: lineOf(source, node),
    };
    if (filter.name !== undefined && info.name !== filter.name) return;
    if (filter.exported !== undefined && info.exported !== filter.exported) return;
    interfaces.push(info);
  });
  return interfaces;
}

export interface TypeAliasInfo {
  readonly name: string;
  readonly exported: boolean;
  readonly line: number;
}

export interface TypeAliasFilter {
  readonly name?: string;
  readonly exported?: boolean;
}

/** Type-alias declarations anywhere in the file. */
export function typeAliasDeclarations(
  source: ParsedSource,
  filter: TypeAliasFilter = {},
): TypeAliasInfo[] {
  const aliases: TypeAliasInfo[] = [];
  walk(source, (node) => {
    if (!ts.isTypeAliasDeclaration(node)) return;
    const info: TypeAliasInfo = {
      name: node.name.text,
      exported: hasModifier(node, ts.SyntaxKind.ExportKeyword),
      line: lineOf(source, node),
    };
    if (filter.name !== undefined && info.name !== filter.name) return;
    if (filter.exported !== undefined && info.exported !== filter.exported) return;
    aliases.push(info);
  });
  return aliases;
}

export interface VariableInfo {
  readonly name: string;
  readonly declarationKind: "const" | "let" | "var";
  readonly exported: boolean;
  readonly typeText: string | undefined;
  readonly initializerText: string | undefined;
  readonly line: number;
}

export interface VariableFilter {
  readonly name?: string;
  readonly declarationKind?: "const" | "let" | "var";
  readonly exported?: boolean;
}

/** Variable declarations, one entry per bound name. */
export function variableDeclarations(
  source: ParsedSource,
  filter: VariableFilter = {},
): VariableInfo[] {
  const variables: VariableInfo[] = [];
  walk(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isVariableDeclarationList(node.parent)) return;
    const list = node.parent;
    const declarationKind =
      (list.flags & ts.NodeFlags.Const) !== 0
        ? "const"
        : (list.flags & ts.NodeFlags.Let) !== 0
          ? "let"
          : "var";
    const statement = list.parent;
    const exported = ts.isVariableStatement(statement) &&
      hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    const infoBase = {
      declarationKind,
      exported,
      typeText: node.type === undefined ? undefined : printType(source, node.type),
      initializerText: node.initializer === undefined
        ? undefined
        : printExpression(source, node.initializer),
      line: lineOf(source, node),
    } satisfies Omit<VariableInfo, "name">;
    for (const name of bindingNamesOf(node.name)) {
      const info: VariableInfo = { name, ...infoBase };
      if (filter.name !== undefined && info.name !== filter.name) continue;
      if (
        filter.declarationKind !== undefined &&
        info.declarationKind !== filter.declarationKind
      ) {
        continue;
      }
      if (filter.exported !== undefined && info.exported !== filter.exported) continue;
      variables.push(info);
    }
  });
  return variables;
}

export type MemberModifier =
  | "public"
  | "private"
  | "protected"
  | "static"
  | "readonly"
  | "abstract"
  | "async"
  | "override"
  | "declare"
  | "export"
  | "default";

const MODIFIER_NAMES: Partial<Record<ts.SyntaxKind, MemberModifier>> = {
  [ts.SyntaxKind.PublicKeyword]: "public",
  [ts.SyntaxKind.PrivateKeyword]: "private",
  [ts.SyntaxKind.ProtectedKeyword]: "protected",
  [ts.SyntaxKind.StaticKeyword]: "static",
  [ts.SyntaxKind.ReadonlyKeyword]: "readonly",
  [ts.SyntaxKind.AbstractKeyword]: "abstract",
  [ts.SyntaxKind.AsyncKeyword]: "async",
  [ts.SyntaxKind.OverrideKeyword]: "override",
  [ts.SyntaxKind.DeclareKeyword]: "declare",
  [ts.SyntaxKind.ExportKeyword]: "export",
  [ts.SyntaxKind.DefaultKeyword]: "default",
};

function memberModifiers(node: ts.Node): MemberModifier[] {
  const names: MemberModifier[] = [];
  for (const modifier of modifierKinds(node)) {
    const name = MODIFIER_NAMES[modifier.kind];
    if (name !== undefined) names.push(name);
  }
  return names;
}

export interface MethodInfo {
  readonly name: string;
  readonly owner: string | undefined;
  readonly ownerKind: "class" | "interface";
  readonly modifiers: readonly MemberModifier[];
  readonly parameters: readonly ParameterInfo[];
  readonly returnTypeText: string | undefined;
  readonly async: boolean;
  readonly hasBody: boolean;
  readonly line: number;
}

export interface MethodFilter {
  readonly name?: string;
  readonly owner?: string;
  readonly ownerKind?: "class" | "interface";
  readonly modifier?: MemberModifier;
  readonly hasBody?: boolean;
}

function methodInfoOf(
  source: ParsedSource,
  node: ts.MethodDeclaration | ts.MethodSignature,
  owner: string | undefined,
  ownerKind: "class" | "interface",
): MethodInfo {
  const modifiers = memberModifiers(node);
  return {
    name: declarationNameText(node.name) ?? printNode(source, node.name),
    owner,
    ownerKind,
    modifiers,
    parameters: (node.parameters ?? []).map((parameter) => parameterInfo(source, parameter)),
    returnTypeText: node.type === undefined ? undefined : printType(source, node.type),
    async: modifiers.includes("async"),
    hasBody: ts.isMethodDeclaration(node) && node.body !== undefined,
    line: lineOf(source, node),
  };
}

/** Methods declared on classes and method signatures declared on interfaces. */
export function methodDeclarations(
  source: ParsedSource,
  filter: MethodFilter = {},
): MethodInfo[] {
  const methods: MethodInfo[] = [];
  walk(source, (node) => {
    if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      const owner = node.name?.text;
      const ownerKind: "class" | "interface" = ts.isClassDeclaration(node) ? "class" : "interface";
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) && !ts.isMethodSignature(member)) continue;
        const info = methodInfoOf(source, member, owner, ownerKind);
        if (filter.name !== undefined && info.name !== filter.name) continue;
        if (filter.owner !== undefined && info.owner !== filter.owner) continue;
        if (filter.ownerKind !== undefined && info.ownerKind !== filter.ownerKind) continue;
        if (filter.modifier !== undefined && !info.modifiers.includes(filter.modifier)) continue;
        if (filter.hasBody !== undefined && info.hasBody !== filter.hasBody) continue;
        methods.push(info);
      }
    }
  });
  return methods;
}

export interface PropertyInfo {
  readonly name: string;
  readonly owner: string | undefined;
  readonly ownerKind: "class" | "interface";
  readonly modifiers: readonly MemberModifier[];
  readonly typeText: string | undefined;
  readonly initializerText: string | undefined;
  readonly line: number;
}

export interface PropertyFilter {
  readonly name?: string;
  readonly owner?: string;
  readonly ownerKind?: "class" | "interface";
  readonly modifier?: MemberModifier;
}

/** Property declarations on classes and property signatures on interfaces. */
export function propertyDeclarations(
  source: ParsedSource,
  filter: PropertyFilter = {},
): PropertyInfo[] {
  const properties: PropertyInfo[] = [];
  walk(source, (node) => {
    if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      const owner = node.name?.text;
      const ownerKind: "class" | "interface" = ts.isClassDeclaration(node) ? "class" : "interface";
      for (const member of node.members) {
        if (!ts.isPropertyDeclaration(member) && !ts.isPropertySignature(member)) continue;
        const modifiers = memberModifiers(member);
        const info: PropertyInfo = {
          name: declarationNameText(member.name) ?? printNode(source, member.name),
          owner,
          ownerKind,
          modifiers,
          typeText: member.type === undefined ? undefined : printType(source, member.type),
          initializerText: ts.isPropertyDeclaration(member) && member.initializer !== undefined
            ? printExpression(source, member.initializer)
            : undefined,
          line: lineOf(source, member),
        };
        if (filter.name !== undefined && info.name !== filter.name) continue;
        if (filter.owner !== undefined && info.owner !== filter.owner) continue;
        if (filter.ownerKind !== undefined && info.ownerKind !== filter.ownerKind) continue;
        if (filter.modifier !== undefined && !info.modifiers.includes(filter.modifier)) continue;
        properties.push(info);
      }
    }
  });
  return properties;
}

// ── Calls and `new` expressions ─────────────────────────────────────────────

export type ArgumentKind =
  | "object"
  | "array"
  | "identifier"
  | "call"
  | "property-access"
  | "string"
  | "template"
  | "number"
  | "boolean"
  | "null"
  | "function"
  | "arrow-function"
  | "spread"
  | "other";

export interface CallArgumentInfo {
  readonly kind: ArgumentKind;
  readonly text: string;
  readonly value: string | undefined;
  readonly isObjectLiteral: boolean;
  readonly isArrayLiteral: boolean;
  readonly isIdentifier: boolean;
  readonly isSpread: boolean;
  readonly isStringLiteral: boolean;
  readonly line: number;
  readonly node: ts.Expression | ts.SpreadElement;
}

function argumentInfo(source: ParsedSource, argument: ts.Expression | ts.SpreadElement): CallArgumentInfo {
  let kind: ArgumentKind = "other";
  let value: string | undefined;
  if (ts.isSpreadElement(argument)) {
    kind = "spread";
  } else if (ts.isObjectLiteralExpression(argument)) {
    kind = "object";
  } else if (ts.isArrayLiteralExpression(argument)) {
    kind = "array";
  } else if (ts.isIdentifier(argument)) {
    kind = "identifier";
  } else if (ts.isCallExpression(argument)) {
    kind = "call";
  } else if (ts.isPropertyAccessExpression(argument)) {
    kind = "property-access";
  } else if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
    kind = "string";
    value = argument.text;
  } else if (ts.isTemplateExpression(argument)) {
    kind = "template";
  } else if (ts.isNumericLiteral(argument)) {
    kind = "number";
    value = argument.text;
  } else if (
    argument.kind === ts.SyntaxKind.TrueKeyword ||
    argument.kind === ts.SyntaxKind.FalseKeyword
  ) {
    kind = "boolean";
    value = argument.kind === ts.SyntaxKind.TrueKeyword ? "true" : "false";
  } else if (argument.kind === ts.SyntaxKind.NullKeyword) {
    kind = "null";
    value = "null";
  } else if (ts.isFunctionExpression(argument)) {
    kind = "function";
  } else if (ts.isArrowFunction(argument)) {
    kind = "arrow-function";
  }
  return {
    kind,
    text: printExpression(source, argument),
    value,
    isObjectLiteral: kind === "object",
    isArrayLiteral: kind === "array",
    isIdentifier: kind === "identifier",
    isSpread: kind === "spread",
    isStringLiteral: kind === "string",
    line: lineOf(source, argument),
    node: argument,
  };
}

function calleeNameOf(source: ParsedSource, expression: ts.LeftHandSideExpression): string {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return printExpression(source, expression as ts.Expression);
}

function isReturnedExpression(node: ts.Node): boolean {
  let current: ts.Node = node;
  while (current.parent !== undefined && ts.isParenthesizedExpression(current.parent)) {
    current = current.parent;
  }
  const parent = current.parent;
  if (parent === undefined) return false;
  if (ts.isReturnStatement(parent)) return parent.expression === current;
  return ts.isArrowFunction(parent) && parent.body === current;
}

export interface CallInfo {
  readonly callee: string;
  readonly calleeName: string;
  readonly args: readonly CallArgumentInfo[];
  readonly line: number;
  readonly isReturned: boolean;
  readonly node: ts.CallExpression;
}

function callInfoOf(source: ParsedSource, node: ts.CallExpression): CallInfo {
  return {
    callee: printExpression(source, node.expression),
    calleeName: calleeNameOf(source, node.expression),
    args: node.arguments.map((argument) => argumentInfo(source, argument)),
    line: lineOf(source, node),
    isReturned: isReturnedExpression(node),
    node,
  };
}

/** Every call expression in source order. */
export function callExpressions(source: ParsedSource): CallInfo[] {
  const calls: CallInfo[] = [];
  walk(source, (node) => {
    if (ts.isCallExpression(node)) calls.push(callInfoOf(source, node));
  });
  return calls;
}

export type ArgumentMatcher =
  | string
  | RegExp
  | { readonly kind: ArgumentKind; readonly value?: string }
  | ((argument: CallArgumentInfo) => boolean);

export interface CallQuery {
  readonly callee?: TextMatcher;
  readonly calleeName?: string;
  readonly args?: readonly ArgumentMatcher[];
  readonly argCount?: number;
  readonly returned?: boolean;
}

export type CallLikeQuery = string | RegExp | CallQuery | ((call: CallInfo) => boolean);

function matchesArgument(matcher: ArgumentMatcher, argument: CallArgumentInfo): boolean {
  if (typeof matcher === "string") return argument.text === matcher;
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(argument.text);
  }
  if (typeof matcher === "function") return matcher(argument);
  if (argument.kind !== matcher.kind) return false;
  if (matcher.value === undefined) return true;
  return argument.value === matcher.value;
}

function matchesCallShape(
  shape: {
    readonly callee: string;
    readonly calleeName: string;
    readonly args: readonly CallArgumentInfo[];
    readonly isReturned: boolean;
  },
  query: CallQuery,
): boolean {
  if (query.callee !== undefined && !matchesText(query.callee, shape.callee)) return false;
  if (query.calleeName !== undefined && query.calleeName !== shape.calleeName) return false;
  if (query.argCount !== undefined && shape.args.length !== query.argCount) return false;
  if (query.returned !== undefined && shape.isReturned !== query.returned) return false;
  if (query.args !== undefined) {
    if (shape.args.length < query.args.length) return false;
    for (const [index, matcher] of query.args.entries()) {
      const argument = shape.args[index];
      if (argument === undefined || !matchesArgument(matcher, argument)) return false;
    }
  }
  return true;
}

function matchesQueryShape<T extends {
  readonly callee: string;
  readonly calleeName: string;
  readonly args: readonly CallArgumentInfo[];
  readonly isReturned: boolean;
}>(
  item: T,
  query: string | RegExp | CallQuery | ((item: T) => boolean) | undefined,
): boolean {
  if (query === undefined) return true;
  if (typeof query === "function") return query(item);
  if (typeof query === "string" || query instanceof RegExp) {
    return matchesText(query, item.callee);
  }
  return matchesCallShape(item, query);
}

/** Calls whose callee/args/return-position match `query`. Args match as a prefix unless `argCount` is set. */
export function callsMatching(
  source: ParsedSource,
  query?: CallLikeQuery,
): CallInfo[] {
  return callExpressions(source).filter((call) => matchesQueryShape(call, query));
}

/** Whether at least one call matches `query`. */
export function hasCall(source: ParsedSource, query?: CallLikeQuery): boolean {
  return callsMatching(source, query).length > 0;
}

export interface NewExpressionInfo {
  readonly callee: string;
  readonly calleeName: string;
  readonly args: readonly CallArgumentInfo[];
  readonly line: number;
  readonly isReturned: boolean;
  readonly node: ts.NewExpression;
}

function newExpressionInfoOf(source: ParsedSource, node: ts.NewExpression): NewExpressionInfo {
  return {
    callee: printExpression(source, node.expression),
    calleeName: calleeNameOf(source, node.expression),
    args: (node.arguments ?? []).map((argument) => argumentInfo(source, argument)),
    line: lineOf(source, node),
    isReturned: isReturnedExpression(node),
    node,
  };
}

/** Every `new` expression in source order. */
export function allNewExpressions(source: ParsedSource): NewExpressionInfo[] {
  const expressions: NewExpressionInfo[] = [];
  walk(source, (node) => {
    if (ts.isNewExpression(node)) expressions.push(newExpressionInfoOf(source, node));
  });
  return expressions;
}

export type NewExpressionQuery =
  | string
  | RegExp
  | CallQuery
  | ((expression: NewExpressionInfo) => boolean);

/** `new` expressions matching `query` (same descriptor shape as calls). */
export function newExpressions(
  source: ParsedSource,
  query?: NewExpressionQuery,
): NewExpressionInfo[] {
  return allNewExpressions(source).filter((expression) => matchesQueryShape(expression, query));
}

/** Whether a `new` expression matches `query`. */
export function hasNewExpression(source: ParsedSource, query: NewExpressionQuery): boolean {
  return newExpressions(source, query).length > 0;
}

// ── Identifiers and property accesses ──────────────────────────────────────

export interface IdentifierInfo {
  readonly name: string;
  readonly line: number;
  readonly node: ts.Identifier;
}

export interface IdentifierFilter {
  readonly name?: string;
  readonly names?: readonly string[];
}

/** Identifier tokens only (comments, strings and template literal text are excluded). */
export function identifiers(
  source: ParsedSource,
  filter: string | IdentifierFilter = {},
): IdentifierInfo[] {
  const names = typeof filter === "string"
    ? new Set([filter])
    : filter.names !== undefined
      ? new Set(filter.names)
      : undefined;
  const name = typeof filter === "string" ? undefined : filter.name;
  const found: IdentifierInfo[] = [];
  walk(source, (node) => {
    if (!ts.isIdentifier(node)) return;
    if (name !== undefined && node.text !== name) return;
    if (names !== undefined && !names.has(node.text)) return;
    found.push({ name: node.text, line: lineOf(source, node), node });
  });
  return found;
}

/** Whether any identifier token has this exact name. */
export function hasIdentifier(source: ParsedSource, name: string): boolean {
  return identifiers(source, name).length > 0;
}

export interface PropertyAccessInfo {
  readonly name: string;
  readonly expressionText: string;
  readonly text: string;
  readonly line: number;
  readonly node: ts.PropertyAccessExpression;
}

export interface PropertyAccessFilter {
  readonly name?: string;
  readonly expressionText?: TextMatcher;
  readonly text?: TextMatcher;
}

/** Dotted property accesses (e.g. `this.db`, `this.db.query` produces both chained nodes). */
export function propertyAccesses(
  source: ParsedSource,
  filter: PropertyAccessFilter = {},
): PropertyAccessInfo[] {
  const found: PropertyAccessInfo[] = [];
  walk(source, (node) => {
    if (!ts.isPropertyAccessExpression(node)) return;
    const expressionText = printExpression(source, node.expression);
    const name = node.name.text;
    const info: PropertyAccessInfo = {
      name,
      expressionText,
      text: `${expressionText}.${name}`,
      line: lineOf(source, node),
      node,
    };
    if (filter.name !== undefined && info.name !== filter.name) return;
    if (filter.expressionText !== undefined && !matchesText(filter.expressionText, info.expressionText)) {
      return;
    }
    if (filter.text !== undefined && !matchesText(filter.text, info.text)) return;
    found.push(info);
  });
  return found;
}

// ── String and template literals ────────────────────────────────────────────

export type StringLiteralKind = "string" | "template";

export interface StringLiteralInfo {
  readonly kind: StringLiteralKind;
  readonly text: string;
  readonly value: string | undefined;
  readonly line: number;
  readonly node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression;
}

function templateExpressionText(source: ParsedSource, node: ts.TemplateExpression): string {
  let text = node.head.text;
  for (const span of node.templateSpans) {
    text += "${" + printExpression(source, span.expression) + "}" + span.literal.text;
  }
  return text;
}

/** String-literal and template-literal contents (without raw source comments). */
export function stringLiterals(source: ParsedSource): StringLiteralInfo[] {
  const literals: StringLiteralInfo[] = [];
  walk(source, (node) => {
    if (ts.isStringLiteral(node)) {
      literals.push({
        kind: "string",
        text: node.text,
        value: node.text,
        line: lineOf(source, node),
        node,
      });
    } else if (ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.push({
        kind: "template",
        text: node.text,
        value: node.text,
        line: lineOf(source, node),
        node,
      });
    } else if (ts.isTemplateExpression(node)) {
      literals.push({
        kind: "template",
        text: templateExpressionText(source, node),
        value: undefined,
        line: lineOf(source, node),
        node,
      });
    }
  });
  return literals;
}

/** Literals whose content contains `fragment`. */
export function stringLiteralsContaining(
  source: ParsedSource,
  fragment: string,
): StringLiteralInfo[] {
  return stringLiterals(source).filter((literal) => literal.text.includes(fragment));
}

/** Total occurrences of `fragment` across all extracted literal contents. */
export function literalOccurrences(source: ParsedSource, fragment: string): number {
  if (fragment.length === 0) return 0;
  let count = 0;
  for (const literal of stringLiterals(source)) {
    count += literal.text.split(fragment).length - 1;
  }
  return count;
}

// ── Object literals ─────────────────────────────────────────────────────────

export interface ObjectLiteralMemberInfo {
  readonly kind: "property" | "shorthand" | "spread" | "method" | "getter" | "setter" | "computed" | "other";
  readonly name: string | undefined;
  readonly spreadText: string | undefined;
  readonly text: string;
  readonly line: number;
}

export interface ObjectLiteralInfo {
  readonly members: readonly ObjectLiteralMemberInfo[];
  readonly text: string;
  readonly line: number;
  readonly isReturned: boolean;
  readonly node: ts.ObjectLiteralExpression;
}

function objectMemberInfoOf(
  source: ParsedSource,
  member: ts.ObjectLiteralElementLike,
): ObjectLiteralMemberInfo {
  const line = lineOf(source, member);
  if (ts.isSpreadAssignment(member)) {
    return {
      kind: "spread",
      name: undefined,
      spreadText: printExpression(source, member.expression),
      text: printNode(source, member),
      line,
    };
  }
  if (ts.isShorthandPropertyAssignment(member)) {
    return {
      kind: "shorthand",
      name: member.name.text,
      spreadText: undefined,
      text: printNode(source, member),
      line,
    };
  }
  if (ts.isPropertyAssignment(member)) {
    const name = declarationNameText(member.name) ?? printNode(source, member.name);
    return {
      kind: ts.isComputedPropertyName(member.name) ? "computed" : "property",
      name,
      spreadText: undefined,
      text: printNode(source, member),
      line,
    };
  }
  if (ts.isMethodDeclaration(member)) {
    return {
      kind: "method",
      name: declarationNameText(member.name) ?? printNode(source, member.name),
      spreadText: undefined,
      text: printNode(source, member),
      line,
    };
  }
  if (ts.isGetAccessorDeclaration(member)) {
    return {
      kind: "getter",
      name: declarationNameText(member.name) ?? printNode(source, member.name),
      spreadText: undefined,
      text: printNode(source, member),
      line,
    };
  }
  if (ts.isSetAccessorDeclaration(member)) {
    return {
      kind: "setter",
      name: declarationNameText(member.name) ?? printNode(source, member.name),
      spreadText: undefined,
      text: printNode(source, member),
      line,
    };
  }
  return {
    kind: "other",
    name: undefined,
    spreadText: undefined,
    text: printNode(source, member),
    line,
  };
}

/** Object-literal expressions with ordered members and spread expressions. */
export function objectLiterals(source: ParsedSource): ObjectLiteralInfo[] {
  const literals: ObjectLiteralInfo[] = [];
  walk(source, (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    literals.push({
      members: node.properties.map((member) => objectMemberInfoOf(source, member)),
      text: printExpression(source, node),
      line: lineOf(source, node),
      isReturned: isReturnedExpression(node),
      node,
    });
  });
  return literals;
}

// ── Type assertions ─────────────────────────────────────────────────────────

export interface TypeAssertionInfo {
  readonly kind: "as" | "angle-bracket";
  readonly typeText: string;
  readonly typeIdentifiers: readonly string[];
  readonly expressionText: string;
  readonly line: number;
  readonly node: ts.AsExpression | ts.TypeAssertion;
}

export interface TypeAssertionFilter {
  readonly typeIdentifier?: string;
  readonly typeText?: TextMatcher;
}

function typeIdentifiersOf(typeNode: ts.TypeNode): string[] {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(typeNode);
  return [...names];
}

/** `as` and angle-bracket type assertions (not annotations or `satisfies`). */
export function typeAssertions(
  source: ParsedSource,
  filter: TypeAssertionFilter = {},
): TypeAssertionInfo[] {
  const assertions: TypeAssertionInfo[] = [];
  walk(source, (node) => {
    if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) return;
    const info: TypeAssertionInfo = {
      kind: ts.isAsExpression(node) ? "as" : "angle-bracket",
      typeText: printType(source, node.type),
      typeIdentifiers: typeIdentifiersOf(node.type),
      expressionText: printExpression(source, node.expression),
      line: lineOf(source, node),
      node,
    };
    if (
      filter.typeIdentifier !== undefined &&
      !info.typeIdentifiers.includes(filter.typeIdentifier)
    ) {
      return;
    }
    if (filter.typeText !== undefined && !matchesText(filter.typeText, info.typeText)) return;
    assertions.push(info);
  });
  return assertions;
}
