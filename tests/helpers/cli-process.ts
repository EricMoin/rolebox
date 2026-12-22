/**
 * Spawn the real CLI entrypoint under an isolated home/config/data tree.
 *
 * Process-level CLI tests need the actual exit status and stdout/stderr
 * streams from `src/cli/main.ts`, but must never read or write the developer's
 * own rolebox directories. The version-check cache is pre-seeded with an older
 * version so the post-command update check never touches the network or adds
 * an update notice to stdout.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnProcess, spawnProcessSync } from "../../scripts/node-process.ts";
import { stripAnsi } from "../../src/utils/text-format.ts";

const CLI_ENTRY = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const TTY_STDIN_ENTRY = fileURLToPath(new URL("../cli/fixtures/tty-stdin-cli.ts", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Unmodified stdout, retaining any ANSI sequences the CLI emitted. */
  readonly rawStdout: string;
  /** Unmodified stderr, retaining any ANSI sequences the CLI emitted. */
  readonly rawStderr: string;
}

/** Isolated environment for one CLI subprocess rooted under `root`. */
export function isolatedCliEnv(
  root: string,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const homeDir = join(root, "home");
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(dataDir, "cache"), { recursive: true });
  writeFileSync(
    join(dataDir, "cache", "version-check.json"),
    JSON.stringify({ latestVersion: "0.0.0", checkedAt: new Date().toISOString() }),
    "utf8",
  );

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ROLEBOX_LOG_")) delete env[key];
  }
  delete env.ROLEBOX_CONFIG_DIR;
  delete env.ROLEBOX_DATA_DIR;
  delete env.ROLEBOX_NO_UPDATE_CHECK;
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_DATA_HOME;

  Object.assign(env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    ROLEBOX_CONFIG_DIR: configDir,
    ROLEBOX_DATA_DIR: dataDir,
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    NO_COLOR: "1",
  });

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Run the real CLI with `args` and return stripped exit status and streams. */
export function runRoleboxCli(
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv },
): CliRunResult {
  const result = spawnProcessSync(["node", CLI_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env,
    timeout: 30_000,
  });
  const rawStdout = result.stdout.toString("utf-8");
  const rawStderr = result.stderr.toString("utf-8");
  return {
    exitCode: result.exitCode,
    stdout: stripAnsi(rawStdout),
    stderr: stripAnsi(rawStderr),
    rawStdout,
    rawStderr,
  };
}

/**
 * Async variant of {@link runRoleboxCli} for tests that host an in-process
 * fixture server (the synchronous variant blocks this process's event loop and
 * would deadlock the server).
 */
export async function runRoleboxCliAsync(
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CliRunResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const child = spawnProcess(["node", CLI_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("CLI run did not exit"));
    }, timeoutMs);
  });
  try {
    const [exitCode, rawStdout, rawStderr] = await Promise.race([
      Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]),
      deadline,
    ]);
    return {
      exitCode,
      stdout: stripAnsi(rawStdout),
      stderr: stripAnsi(rawStderr),
      rawStdout,
      rawStderr,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run the real CLI entry with stdin marked as a TTY and a scripted answer
 * written to the piped stdin. Used to exercise readline confirmation flows
 * through the real process boundary.
 */
export async function runRoleboxCliWithStdinTty(
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; input: string; timeoutMs?: number },
): Promise<CliRunResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const child = spawnProcess(["node", TTY_STDIN_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(options.input);
  child.stdin.end();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("interactive CLI run did not exit"));
    }, timeoutMs);
  });
  try {
    const [exitCode, rawStdout, rawStderr] = await Promise.race([
      Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]),
      deadline,
    ]);
    return {
      exitCode,
      stdout: stripAnsi(rawStdout),
      stderr: stripAnsi(rawStderr),
      rawStdout,
      rawStderr,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Overwrite the isolated update-check cache used by the spawned CLI. */
export function writeVersionCache(
  env: NodeJS.ProcessEnv,
  cache: { latestVersion: string; checkedAt: string },
): void {
  const dataDir = env.ROLEBOX_DATA_DIR;
  if (!dataDir) throw new Error("writeVersionCache requires ROLEBOX_DATA_DIR");
  const cacheDir = join(dataDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "version-check.json"), JSON.stringify(cache), "utf8");
}
