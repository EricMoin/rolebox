/**
 * Subcommand option-placement normalization for citty command trees.
 *
 * citty 0.2.2 finds a subcommand with only the parent's `argsDef` and then
 * slices `rawArgs` after the subcommand token. Options placed before the
 * subcommand are either dropped or misread as the subcommand name when their
 * value flag is not declared on the parent. `withSubcommandDispatch` installs a
 * `setup` hook that moves the selected subcommand path ahead of the remaining
 * arguments, preserving relative option order, so options work on either side
 * of the subcommand. It also rejects options the selected command does not
 * declare, instead of letting citty's non-strict parser silently ignore them.
 *
 * Commands that validate their own option keys (the `logs` family) opt out via
 * `keepOwnOptionValidation`.
 */

import type { ArgsDef, ArgDef, CommandContext, CommandDef, Resolvable } from "citty";
import { sanitizeTextForDisplay } from "./display-safety.ts";

const OWN_OPTION_VALIDATION = Symbol("rolebox.ownOptionValidation");

type AnyCommandDef = CommandDef<any>;
type OptionValidationCommand = AnyCommandDef & { [OWN_OPTION_VALIDATION]?: boolean };

interface OptionSpec {
  readonly takesValue: boolean;
  readonly isBoolean: boolean;
  /**
   * Camel-case spelling citty registers as an accepted option alias. It lets a
   * declared `no-*` option bypass citty's unconditional `--no-` negation
   * preprocessing while remaining the same option.
   */
  readonly parseName: string;
}

interface ParsedOptionToken {
  /** The option path before `=value`, including leading dashes. */
  readonly rawName: string;
  /** The option name without leading dashes (including any `no-` prefix). */
  readonly name: string;
  readonly inlineValue: boolean;
  readonly negated: boolean;
}

interface ResolvedCommandPath {
  readonly path: string[];
  readonly rest: string[];
  readonly command: AnyCommandDef;
  readonly argsDef: ArgsDef;
  /** The first positional token that names no declared subcommand, if any. */
  readonly unknownCommand?: string;
}

async function resolveValue<T>(value: Resolvable<T>): Promise<T> {
  return typeof value === "function" ? await (value as () => T | Promise<T>)() : await value;
}

function toAliasArray(alias: string | string[] | undefined): string[] {
  if (alias === undefined) return [];
  return Array.isArray(alias) ? alias : [alias];
}

function camelCaseName(name: string): string {
  return name.replace(/[-_]+([a-zA-Z0-9])/g, (_match, ch: string) => ch.toUpperCase());
}

function kebabCaseName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase();
}

function acceptedOptionNames(name: string, def: ArgDef): string[] {
  const alias = "alias" in def ? def.alias : undefined;
  return [
    name,
    camelCaseName(name),
    kebabCaseName(name),
    ...toAliasArray(alias),
  ];
}

function buildOptionLookup(argsDef: ArgsDef): Map<string, OptionSpec> {
  const lookup = new Map<string, OptionSpec>();
  for (const [name, def] of Object.entries(argsDef)) {
    if (def.type === "positional") continue;
    const spec: OptionSpec = {
      takesValue: def.type === "string" || def.type === "enum",
      isBoolean: def.type === "boolean",
      parseName: camelCaseName(name),
    };
    for (const accepted of acceptedOptionNames(name, def)) {
      if (!lookup.has(accepted)) lookup.set(accepted, spec);
    }
  }
  return lookup;
}

function parseOptionToken(token: string): ParsedOptionToken | null {
  if (!token.startsWith("-") || token === "-") return null;
  const equals = token.indexOf("=");
  const rawName = equals === -1 ? token : token.slice(0, equals);
  const name = rawName.replace(/^-+/, "");
  if (name.length === 0) return null;
  return {
    rawName,
    name,
    inlineValue: equals !== -1,
    negated: rawName.startsWith("--") && name.startsWith("no-"),
  };
}

/**
 * Rewrite declared options whose names start with `no-` into the camel-case
 * spelling citty accepts without treating the token as option negation. Only
 * names declared on the selected command are rewritten; ordinary `--no-<bool>`
 * tokens keep citty's negation semantics and unknown tokens are left for
 * validation to reject.
 */
function rewriteDeclaredNoPrefixedOptions(
  args: readonly string[],
  lookup: ReadonlyMap<string, OptionSpec>,
): string[] {
  const rewritten: string[] = [];
  let afterTerminator = false;
  let consumeNext = false;
  for (const token of args) {
    if (afterTerminator) {
      rewritten.push(token);
      continue;
    }
    if (consumeNext) {
      consumeNext = false;
      rewritten.push(token);
      continue;
    }
    if (token === "--") {
      afterTerminator = true;
      rewritten.push(token);
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      rewritten.push(token);
      continue;
    }
    if (!token.startsWith("--")) {
      // A separate short value option consumes the next token as its value.
      if (!token.includes("=")) {
        if (token.length === 2) {
          consumeNext = lookup.get(token.slice(1))?.takesValue === true;
        } else {
          for (let j = 1; j < token.length; j++) {
            const spec = lookup.get(token[j]!);
            if (spec === undefined) break;
            if (spec.takesValue) {
              if (j === token.length - 1) consumeNext = true;
              break;
            }
          }
        }
      }
      rewritten.push(token);
      continue;
    }
    const parsed = parseOptionToken(token);
    if (parsed === null || !parsed.negated) {
      if (
        parsed !== null &&
        parsed.inlineValue === false &&
        lookup.get(parsed.name)?.takesValue === true
      ) {
        consumeNext = true;
      }
      rewritten.push(token);
      continue;
    }
    const declared = lookup.get(parsed.name);
    if (declared === undefined) {
      rewritten.push(token);
      continue;
    }
    if (!parsed.inlineValue) consumeNext = declared.takesValue;
    const equals = token.indexOf("=");
    const suffix = equals === -1 ? "" : token.slice(equals);
    rewritten.push(`--${declared.parseName}${suffix}`);
  }
  return rewritten;
}

/**
 * Find the index of the first positional token that could name a subcommand.
 * Unknown options are assumed to consume the following non-option token unless
 * that token is itself a known subcommand name; this lets a subcommand's value
 * options appear before the subcommand token without knowing every descendant's
 * argument definitions up front.
 */
function findSubcommandIndex(
  args: readonly string[],
  lookup: ReadonlyMap<string, OptionSpec>,
  subcommandNames: ReadonlySet<string>,
): number {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return -1;
    if (arg.startsWith("-")) {
      const parsed = parseOptionToken(arg);
      if (parsed === null) continue;
      if (parsed.negated) {
        const declared = lookup.get(parsed.name);
        if (declared !== undefined) {
          if (declared.takesValue && !parsed.inlineValue) i++;
          continue;
        }
        const base = lookup.get(parsed.name.slice("no-".length));
        if (base?.isBoolean === true) continue;
        if (!parsed.inlineValue) {
          const next = args[i + 1];
          if (next !== undefined && !next.startsWith("-") && !subcommandNames.has(next)) {
            i++;
          }
        }
        continue;
      }
      const spec = lookup.get(parsed.name);
      if (spec !== undefined) {
        if (spec.takesValue && !parsed.inlineValue) i++;
        continue;
      }
      if (!parsed.inlineValue) {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-") && !subcommandNames.has(next)) {
          i++;
        }
      }
      continue;
    }
    return i;
  }
  return -1;
}

async function extractCommandPath(
  command: AnyCommandDef,
  args: readonly string[],
): Promise<ResolvedCommandPath> {
  const argsDef = await resolveValue(command.args ?? {});
  const subCommands = await resolveValue(command.subCommands);
  if (subCommands === undefined || subCommands === null) {
    return { path: [], rest: [...args], command, argsDef };
  }
  const names = Object.keys(subCommands);
  if (names.length === 0) {
    return { path: [], rest: [...args], command, argsDef };
  }
  const nameSet = new Set(names);
  const index = findSubcommandIndex(args, buildOptionLookup(argsDef), nameSet);
  if (index === -1) {
    // No explicit subcommand token: a declared default child parses the same
    // arguments, so validate against its contract too.
    const defaultName =
      command.default === undefined ? undefined : await resolveValue(command.default);
    const defaultEntry = defaultName === undefined ? undefined : subCommands[defaultName];
    if (defaultEntry !== undefined) {
      const defaultCommand = await resolveValue(defaultEntry);
      const defaultArgsDef = await resolveValue(defaultCommand.args ?? {});
      return { path: [], rest: [...args], command: defaultCommand, argsDef: defaultArgsDef };
    }
    return { path: [], rest: [...args], command, argsDef };
  }
  const token = args[index]!;
  if (!nameSet.has(token)) {
    // Unknown first positional: leave it in place and report the token so the
    // entry point can render the unknown-command error without loading every
    // unrelated command module just to inspect aliases.
    return { path: [], rest: [...args], command, argsDef, unknownCommand: token };
  }
  const child = await resolveValue(subCommands[token]!);
  const childResult = await extractCommandPath(child, args.slice(index + 1));
  return {
    path: [token, ...childResult.path],
    rest: [...args.slice(0, index), ...childResult.rest],
    command: childResult.command,
    argsDef: childResult.argsDef,
    ...(childResult.unknownCommand !== undefined
      ? { unknownCommand: childResult.unknownCommand }
      : {}),
  };
}

function assertKnownOptions(args: readonly string[], argsDef: ArgsDef): void {
  const lookup = buildOptionLookup(argsDef);
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    // Grouped short flags (`-ay`) or attached short values (`-oX`) follow
    // node:util.parseArgs semantics: booleans may be grouped, and a value
    // option consumes the rest of the token or the following argument.
    if (token.startsWith("-") && !token.startsWith("--") && token.length > 2 && !token.includes("=")) {
      for (let j = 1; j < token.length; j++) {
        const char = token[j]!;
        const spec = lookup.get(char);
        if (spec === undefined) {
          throw new Error(`Unknown option ${sanitizeTextForDisplay(`-${char}`)}`);
        }
        if (spec.takesValue) {
          if (j === token.length - 1 && i + 1 < args.length) i++;
          break;
        }
      }
      continue;
    }
    const parsed = parseOptionToken(token);
    if (parsed === null) continue;
    if (parsed.negated) {
      const declared = lookup.get(parsed.name);
      if (declared !== undefined) {
        if (declared.takesValue && !parsed.inlineValue && i + 1 < args.length) {
          i++;
        }
        continue;
      }
      const baseName = parsed.name.slice("no-".length);
      if (lookup.get(baseName)?.isBoolean === true) continue;
      throw new Error(`Unknown option ${sanitizeTextForDisplay(parsed.rawName)}`);
    }
    const spec = lookup.get(parsed.name);
    if (spec === undefined) {
      throw new Error(`Unknown option ${sanitizeTextForDisplay(parsed.rawName)}`);
    }
    if (spec.takesValue && !parsed.inlineValue && i + 1 < args.length) {
      i++;
    }
  }
}

/**
 * Resolve the selected command and its parent for usage/help rendering.
 * Unknown commands resolve to the root command, matching citty's own help
 * resolution.
 */
export async function resolveCommandForUsage(
  command: AnyCommandDef,
  rawArgs: readonly string[],
): Promise<{ command: AnyCommandDef; parent: AnyCommandDef | undefined }> {
  const resolved = await extractCommandPath(command, rawArgs);
  let current: AnyCommandDef = command;
  let parent: AnyCommandDef | undefined;
  for (const name of resolved.path) {
    const subCommands = await resolveValue(current.subCommands);
    const next = subCommands?.[name];
    if (next === undefined) return { command: current, parent };
    parent = current;
    current = await resolveValue(next);
  }
  return { command: current, parent };
}

/**
 * Return argv with the selected subcommand path moved ahead of the remaining
 * options/positionals. Used before `runMain` so help lookup also sees the
 * normalized layout.
 */
export interface NormalizedSubcommandInvocation {
  readonly args: string[];
  readonly unknownCommand?: string;
}

/**
 * Normalize argv like {@link normalizeSubcommandArgs} and also report the
 * first unrecognized subcommand token (if any) so entry points can reject
 * unknown commands without resolving unrelated lazy loaders.
 */
export async function normalizeSubcommandInvocation(
  command: AnyCommandDef,
  rawArgs: readonly string[],
): Promise<NormalizedSubcommandInvocation> {
  const resolved = await extractCommandPath(command, rawArgs);
  const lookup = buildOptionLookup(resolved.argsDef);
  const rewrittenRest = rewriteDeclaredNoPrefixedOptions(resolved.rest, lookup);
  const args =
    resolved.path.length === 0 ? rewrittenRest : [...resolved.path, ...rewrittenRest];
  return resolved.unknownCommand === undefined
    ? { args }
    : { args, unknownCommand: resolved.unknownCommand };
}

export async function normalizeSubcommandArgs(
  command: AnyCommandDef,
  rawArgs: readonly string[],
): Promise<string[]> {
  return (await normalizeSubcommandInvocation(command, rawArgs)).args;
}

/**
 * Keep a command's own option-key validation instead of the generic
 * unknown-option check installed by `withSubcommandDispatch`.
 */
export function keepOwnOptionValidation<T extends AnyCommandDef>(command: T): T {
  Object.defineProperty(command, OWN_OPTION_VALIDATION, {
    value: true,
    enumerable: true,
    configurable: true,
  });
  return command;
}

/**
 * Normalize options before/after a subcommand and reject undeclared options for
 * the selected command. Preserves any existing `setup` hook.
 */
export function withSubcommandDispatch<T extends AnyCommandDef>(command: T): T {
  const existingSetup = command.setup;
  const wrapped: T = {
    ...command,
    async setup(context: CommandContext<any>) {
      const rawArgs = context.rawArgs;
      const resolved = await extractCommandPath(context.cmd, rawArgs);
      const lookup = buildOptionLookup(resolved.argsDef);
      const rewrittenRest = rewriteDeclaredNoPrefixedOptions(resolved.rest, lookup);
      const normalized = [...resolved.path, ...rewrittenRest];
      if (
        normalized.length !== rawArgs.length ||
        normalized.some((value, index) => value !== rawArgs[index])
      ) {
        rawArgs.splice(0, rawArgs.length, ...normalized);
      }
      const validatesOwnOptions =
        (resolved.command as OptionValidationCommand)[OWN_OPTION_VALIDATION] === true;
      if (!validatesOwnOptions) {
        assertKnownOptions(rewrittenRest, resolved.argsDef);
      }
      if (existingSetup !== undefined) {
        await existingSetup(context);
      }
    },
  } as T;
  return wrapped;
}
