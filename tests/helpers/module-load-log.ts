/**
 * Spawn a Node process with the module-resolution probe preloaded.
 *
 * Returns the process result plus the resolved URLs (and the subset that are
 * CLI command modules), so lazy-loading tests observe real ESM resolution.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnProcessSync } from "../../scripts/node-process.ts";

export const MODULE_LOAD_HOOK = fileURLToPath(
  new URL("../cli/fixtures/module-load-hook.ts", import.meta.url),
);

export interface ModuleLoadProbeResult {
  readonly result: ReturnType<typeof spawnProcessSync>;
  readonly urls: readonly string[];
  readonly commandModules: readonly string[];
  readonly runtimeGraphModules: readonly string[];
}

function extractCommandModules(urls: readonly string[]): string[] {
  const modules = new Set<string>();
  for (const url of urls) {
    const match = /\/src\/cli\/commands\/([^?#]+)/.exec(url);
    if (match) modules.add(decodeURIComponent(match[1]!));
  }
  return [...modules].sort();
}

/**
 * Platform adapter/runtime graph modules that static CLI entry paths (root
 * help, version, unknown-command, version-check) must not eagerly resolve.
 */
const RUNTIME_GRAPH_PATTERNS: readonly RegExp[] = [
  /\/src\/platform\/adapters\//,
  /\/src\/platform\/registry\.ts(?:[?#]|$)/,
  /\/src\/graph\//,
  /\/src\/resolver\//,
  /\/src\/memory\//,
  /\/src\/platform\/model-catalog\//,
];

function extractRuntimeGraphModules(urls: readonly string[]): string[] {
  const modules = new Set<string>();
  for (const url of urls) {
    if (RUNTIME_GRAPH_PATTERNS.some((pattern) => pattern.test(url))) modules.add(url);
  }
  return [...modules].sort();
}

export function runWithModuleLog(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly logFile: string;
  readonly blockModule?: string;
  readonly timeout?: number;
}): ModuleLoadProbeResult {
  rmSync(options.logFile, { force: true });
  const env: NodeJS.ProcessEnv = {
    ...options.env,
    ROLEBOX_TEST_MODULE_LOG: options.logFile,
  };
  if (options.blockModule !== undefined) {
    env.ROLEBOX_TEST_BLOCK_MODULE = options.blockModule;
  } else {
    delete env.ROLEBOX_TEST_BLOCK_MODULE;
  }

  const result = spawnProcessSync(
    ["node", "--import", MODULE_LOAD_HOOK, ...options.args],
    { cwd: options.cwd, env, timeout: options.timeout ?? 30_000 },
  );
  const urls = existsSync(options.logFile)
    ? readFileSync(options.logFile, "utf-8")
        .split("\n")
        .filter((line) => line.length > 0)
    : [];
  return {
    result,
    urls,
    commandModules: extractCommandModules(urls),
    runtimeGraphModules: extractRuntimeGraphModules(urls),
  };
}
