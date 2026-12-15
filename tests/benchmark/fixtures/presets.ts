import { canonicalJson, sha256Hex } from "../../../src/benchmark/digest.ts";
import type {
  BenchmarkPresetActivation,
  BenchmarkPresetDefinition,
  BenchmarkPresetRef,
  BenchmarkPresetSource,
} from "../../../src/benchmark/types.ts";

/** Fixed preset digests shared by the benchmark preset fixtures. */
export const PRESET_A_DIGEST = "f".repeat(64);
export const PRESET_B_DIGEST = "c".repeat(64);

/** A resolvable DSH row used as real tool/prompt evidence by host seam tests. */
export const PRESET_TOOL_MODULE = "@deepseek-ai/dsh-tool-fs";
/** A stable literal contributed by {@link PRESET_TOOL_MODULE}'s system-prompt section. */
export const PRESET_TOOL_MARKER = "Use the read tool";

/** A valid self-contained preset definition whose rows are installed packages. */
export function presetDefinition(
  id = "focused",
  plugins: unknown[] = [{ id: "file-tools", name: PRESET_TOOL_MODULE, config: {} }],
): BenchmarkPresetDefinition {
  return { id, name: `${id} mode`, description: "Fixture agent preset.", order: 5, plugins };
}

/** The digest of a frozen definition, exactly as the parent computes it. */
export function presetDigest(definition: BenchmarkPresetDefinition): string {
  return sha256Hex(canonicalJson(definition));
}

export interface DeclarationRowOptions {
  /** Row id inside the Loader `insert` list. */
  rowId?: string;
  /** Preset id declared by the `@deepseek-ai/dsh-agent-preset` row. */
  id?: string;
  /** Nested plugin rows. */
  plugins?: unknown[];
  /** Extra preset config fields (name, order, ...). */
  config?: Record<string, unknown>;
}

/**
 * A Loader YAML declaration file: a top-level patch list whose `insert` rows
 * expand to the `@deepseek-ai/dsh-agent-preset` row.
 */
export function presetDeclaration(options: DeclarationRowOptions = {}): string {
  const { rowId = "preset-fixture", id = "focused", plugins = [{ name: PRESET_TOOL_MODULE, config: {} }], config = {} } = options;
  return [
    "- insert:",
    `    - id: ${rowId}`,
    '      name: "@deepseek-ai/dsh-agent-preset"',
    "      config:",
    `        id: ${id}`,
    ...Object.entries(config).map(([key, value]) => `        ${key}: ${JSON.stringify(value)}`),
    "        plugins:",
    ...plugins.flatMap((plugin) => [
      `          - name: ${JSON.stringify((plugin as { name: string }).name)}`,
      `            config: ${JSON.stringify((plugin as { config?: unknown }).config ?? {})}`,
    ]),
    "",
  ].join("\n");
}

/** A serializable preset reference (no declaration path). */
export function presetRef(
  id = "focused",
  source: BenchmarkPresetSource = "suite",
  digest = PRESET_A_DIGEST,
  promptContains?: string,
): BenchmarkPresetRef {
  return { id, source, digest, ...(promptContains !== undefined ? { promptContains } : {}) };
}

/** Verified child composition evidence matching {@link presetRef}. */
export function presetActivation(
  id = "focused",
  overrides: Partial<BenchmarkPresetActivation> = {},
): BenchmarkPresetActivation {
  return {
    id,
    source: "suite",
    digest: PRESET_A_DIGEST,
    modulesDigest: "a".repeat(64),
    moduleCount: 1,
    promptVerified: false,
    ...overrides,
  };
}
