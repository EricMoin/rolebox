/**
 * CLI entrypoint output, error and exit-code contracts.
 *
 * Everything here runs the real `src/cli/main.ts` process so stdout/stderr
 * purity, stream routing, exit status and cleanup behavior are observed at the
 * user-visible boundary.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dump } from "js-yaml";
import { spawnProcess, spawnProcessSync } from "../../scripts/node-process.ts";
import { isolatedCliEnv, runRoleboxCli, writeVersionCache } from "../helpers/cli-process.ts";
import { makeRecord } from "../helpers/log.ts";
import { computeIntegrity } from "../../src/cli/registry-client.ts";
import { stripAnsi } from "../../src/utils/text-format.ts";

const CLI_ENTRY = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const TTY_FIXTURE = fileURLToPath(new URL("./fixtures/tty-stderr-cli.ts", import.meta.url));
const TTY_STDOUT_FIXTURE = fileURLToPath(new URL("./fixtures/tty-stdout-cli.ts", import.meta.url));
const STDERR_BOUNDARY_FIXTURE = fileURLToPath(
  new URL("./fixtures/stderr-boundary-cli.ts", import.meta.url),
);
const PACKAGE_VERSION = (
  JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf-8")) as {
    version: string;
  }
).version;
const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-cli-main-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function envFor(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return isolatedCliEnv(root, overrides);
}

function setFreshCache(env: NodeJS.ProcessEnv, latestVersion = "9.9.999"): void {
  writeVersionCache(env, { latestVersion, checkedAt: new Date().toISOString() });
}

function setExpiredCache(env: NodeJS.ProcessEnv, latestVersion = "9.9.999"): void {
  writeVersionCache(env, {
    latestVersion,
    checkedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
  });
}

function writeConfig(env: NodeJS.ProcessEnv, registries: unknown[]): void {
  const dir = env.ROLEBOX_CONFIG_DIR!;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.yaml"), dump({ registries }), "utf-8");
}

function writeLock(env: NodeJS.ProcessEnv, entries: unknown[]): void {
  const dir = env.ROLEBOX_CONFIG_DIR!;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rolebox.lock"), dump({ version: 1, roles: entries }), "utf-8");
}

function writeRole(env: NodeJS.ProcessEnv, registry: string, role: string, version: string, yaml: string): string {
  const dir = join(env.ROLEBOX_DATA_DIR!, "roles", registry, `${role}@${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "role.yaml"), yaml, "utf-8");
  return dir;
}

function lockEntry(role: string, registry: string, version = "1.0.0", integrity = "sha256-a"): Record<string, string> {
  return {
    role,
    registry,
    version,
    installedAt: "2024-01-01T00:00:00Z",
    integrity,
  };
}

function runFixture(
  fixture: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = root,
): {
  exitCode: number;
  stdout: string;
  stderr: string;
  rawStdout: string;
  rawStderr: string;
} {
  const result = spawnProcessSync(["node", fixture, ...args], {
    cwd,
    env,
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

function runTtyFixture(args: readonly string[], env: NodeJS.ProcessEnv, cwd = root) {
  return runFixture(TTY_FIXTURE, args, env, cwd);
}

function runTtyStdoutFixture(args: readonly string[], env: NodeJS.ProcessEnv, cwd = root) {
  return runFixture(TTY_STDOUT_FIXTURE, args, env, cwd);
}

function interactiveEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return envFor({
    TERM: "xterm-256color",
    NO_COLOR: undefined,
    CI: undefined,
    TEST: undefined,
    ROLEBOX_NO_UPDATE_CHECK: undefined,
    ...overrides,
  });
}

// ── Help and version entry paths ────────────────────────────────────

describe("CLI help and version entry points", () => {
  it.each(["--help", "-h"])("root %s exits 0 with usage on stdout and empty stderr", (flag) => {
    const env = interactiveEnv({ NO_COLOR: "1" });
    setFreshCache(env);

    const result = runTtyFixture([flag], env);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("USAGE rolebox");
    expect(result.stdout).toContain("status");
    expect(result.stdout).toContain("memory");
    expect(result.stdout).not.toContain("Update available");
  });

  it.each([
    { args: ["status", "--help"], usage: "USAGE rolebox status" },
    { args: ["status", "-h"], usage: "USAGE rolebox status" },
    { args: ["logs", "--help"], usage: "USAGE rolebox logs" },
    { args: ["logs", "-h"], usage: "USAGE rolebox logs" },
    { args: ["logs", "files", "--help"], usage: "USAGE logs files" },
    { args: ["logs", "files", "-h"], usage: "USAGE logs files" },
  ])("$args exits 0 with subcommand usage on stdout and empty stderr", ({ args, usage }) => {
    const env = interactiveEnv({ NO_COLOR: "1" });
    setFreshCache(env);

    const result = runTtyFixture(args, env);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(usage);
    expect(result.stdout).not.toContain("Update available");
  });

  it.each(["--version", "-v"])("%s prints the package version to stdout and nothing else", (flag) => {
    const env = interactiveEnv({ NO_COLOR: "1" });
    setFreshCache(env);

    const result = runTtyFixture([flag], env);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(PACKAGE_VERSION);
    expect(result.stdout).not.toContain("Update available");
  });
});

// ── Help color policy ───────────────────────────────────────────────

describe("CLI help color policy", () => {
  it("emits ANSI styling on an eligible TTY stdout", () => {
    const env = interactiveEnv();
    setFreshCache(env);

    const result = runTtyStdoutFixture(["--help"], env);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("USAGE rolebox");
    expect(result.rawStdout).toContain("\u001b[");
    expect(result.rawStdout).not.toContain("Update available");
  });

  it.each([
    { name: "NO_COLOR=1", overrides: { NO_COLOR: "1" } },
    { name: "NO_COLOR=0", overrides: { NO_COLOR: "0" } },
    { name: "CI=1", overrides: { CI: "1" } },
    { name: "TERM=dumb", overrides: { TERM: "dumb" } },
  ])("keeps help plain for $name", ({ overrides }) => {
    const env = interactiveEnv(overrides);
    setFreshCache(env);

    const result = runTtyStdoutFixture(["--help"], env);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("USAGE rolebox");
    expect(result.rawStdout).not.toContain("\u001b[");
    expect(result.rawStdout).not.toContain("Update available");
  });

  it("keeps help plain when stdout is not a TTY even with a color-capable environment", () => {
    const env = interactiveEnv();
    setFreshCache(env);

    const result = runRoleboxCli(["--help"], { cwd: root, env });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("USAGE rolebox");
    expect(result.rawStdout).not.toContain("\u001b[");
  });
});

// ── Shared stderr writer at the real entry boundary ────────────────

describe("CLI entry stderr boundary", () => {
  const expectedLine = (styled: boolean): string =>
    styled
      ? "\u001b[31mBad\u001b[39m raw \\x1B[31mRED\\x1B[39m"
      : "Bad raw \\x1B[31mRED\\x1B[39m";

  it.each([
    {
      name: "an eligible TTY",
      tty: true,
      overrides: {},
      styled: true,
    },
    {
      name: "NO_COLOR=1 on a TTY",
      tty: true,
      overrides: { NO_COLOR: "1" },
      styled: false,
    },
    {
      name: "NO_COLOR=0 on a TTY",
      tty: true,
      overrides: { NO_COLOR: "0" },
      styled: false,
    },
    {
      name: "CI=1 on a TTY",
      tty: true,
      overrides: { CI: "1" },
      styled: false,
    },
    {
      name: "TERM=dumb on a TTY",
      tty: true,
      overrides: { TERM: "dumb" },
      styled: false,
    },
    {
      name: "a non-TTY",
      tty: false,
      overrides: {},
      styled: false,
    },
  ])("sanitizes palette and data SGR exactly once for $name", ({ tty, overrides, styled }) => {
    const env = interactiveEnv({
      ROLEBOX_TEST_STDERR_TTY: tty ? "1" : "0",
      ...overrides,
    });

    const result = runFixture(STDERR_BOUNDARY_FIXTURE, [], env);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.rawStderr).toBe(`${expectedLine(styled)}\n`);
    expect(result.rawStderr.trimEnd().split("\n")).toHaveLength(1);
    if (!styled) expect(result.rawStderr).not.toContain("\u001b");
  });

  it.each([
    { name: "an eligible TTY", tty: true, overrides: {} },
    { name: "NO_COLOR=1 on a TTY", tty: true, overrides: { NO_COLOR: "1" } },
    { name: "CI=1 on a TTY", tty: true, overrides: { CI: "1" } },
    { name: "TERM=dumb on a TTY", tty: true, overrides: { TERM: "dumb" } },
    { name: "a non-TTY", tty: false, overrides: {} },
  ])("keeps real CLI error output one clean line for $name", ({ tty, overrides }) => {
    const env = interactiveEnv(overrides);
    const args = ["memory", "show", "stderr-boundary-missing"];
    const result = tty
      ? runTtyFixture(args, env)
      : runRoleboxCli(args, { cwd: root, env });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.rawStderr).toBe("Memory not found: stderr-boundary-missing\n");
    expect(result.rawStderr.trimEnd().split("\n")).toHaveLength(1);
    expect(result.rawStderr).not.toContain("\u001b");
    expect(result.rawStderr).not.toContain("\\x1B");
  });
});

// ── Machine-readable commands stay pure JSON ────────────────────────

describe("machine-readable CLI output with fresh and expired version caches", () => {
  interface MachineCase {
    readonly name: string;
    readonly setup: (env: NodeJS.ProcessEnv) => void;
    readonly args: () => string[];
    readonly verify: (stdout: string) => void;
  }

  const cases: MachineCase[] = [
    {
      name: "list --json",
      setup: (env) => writeLock(env, [lockEntry("cli-role", "hub")]),
      args: () => ["list", "--json"],
      verify: (stdout) => {
        const parsed = JSON.parse(stdout) as Array<{ role: string }>;
        expect(parsed.map((entry) => entry.role)).toEqual(["cli-role"]);
      },
    },
    {
      name: "status --json",
      setup: (env) => writeLock(env, []),
      args: () => ["status", "--json"],
      verify: (stdout) => {
        const parsed = JSON.parse(stdout) as { roles: unknown[]; targets: unknown[] };
        expect(Array.isArray(parsed.roles)).toBe(true);
        expect(parsed.targets.length).toBeGreaterThan(0);
      },
    },
    {
      name: "info --json",
      setup: (env) => {
        writeRole(env, "hub", "cli-role", "1.0.0", "name: CLI Role\n");
        writeLock(env, [lockEntry("cli-role", "hub")]);
      },
      args: () => ["info", "cli-role", "--json"],
      verify: (stdout) => {
        const parsed = JSON.parse(stdout) as { role: string; name: string };
        expect(parsed.role).toBe("cli-role");
        expect(parsed.name).toBe("CLI Role");
      },
    },
    {
      name: "monitor --json",
      setup: () => {},
      args: () => ["monitor", "--json"],
      verify: (stdout) => {
        const parsed = JSON.parse(stdout) as { projectDir: string; tasks: unknown[] };
        expect(typeof parsed.projectDir).toBe("string");
        expect(Array.isArray(parsed.tasks)).toBe(true);
      },
    },
    {
      name: "logs --json",
      setup: (env) => {
        const logDir = join(root, "logs");
        mkdirSync(logDir, { recursive: true });
        const record = makeRecord({ time: 1, level: "info", channel: "cli", message: "pure json record" });
        writeFileSync(join(logDir, "cli.log"), `${JSON.stringify(record)}\n`, "utf-8");
        // keep env parameter referenced for symmetry
        void env;
      },
      args: () => ["logs", "--json", "--log-dir", join(root, "logs")],
      verify: (stdout) => {
        const lines = stdout.trim().split("\n");
        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0]!) as { message: string };
        expect(parsed.message).toBe("pure json record");
      },
    },
    {
      name: "registry list --json",
      setup: (env) => writeConfig(env, [{ name: "hub", url: "https://github.com/owner/hub" }]),
      args: () => ["registry", "list", "--json"],
      verify: (stdout) => {
        const parsed = JSON.parse(stdout) as Array<{ name: string; url: string }>;
        expect(Array.isArray(parsed)).toBe(true);
        const hub = parsed.find((entry) => entry.name === "hub");
        expect(hub?.url).toBe("https://github.com/owner/hub");
      },
    },
    {
      name: "logs files --json",
      setup: () => {
        const logDir = join(root, "logs");
        mkdirSync(logDir, { recursive: true });
        const record = makeRecord({ time: 1, level: "info", channel: "cli", message: "file record" });
        writeFileSync(join(logDir, "cli.log"), `${JSON.stringify(record)}\n`, "utf-8");
      },
      args: () => ["logs", "files", "--log-file", join(root, "logs", "cli.log"), "--json"],
      verify: (stdout) => {
        const logFile = join(root, "logs", "cli.log");
        const parsed = JSON.parse(stdout) as {
          source: { kind: string; path: string };
          files: Array<{ path: string; rotation: number; active: boolean }>;
          activeFiles: number;
          rotatedFiles: number;
        };
        expect(parsed.source).toEqual({ kind: "file", path: logFile });
        expect(parsed.files).toEqual([
          expect.objectContaining({ path: logFile, rotation: 0, active: true }),
        ]);
        expect(parsed.activeFiles).toBe(1);
        expect(parsed.rotatedFiles).toBe(0);
      },
    },
    {
      name: "memory export --format json",
      setup: () => {
        mkdirSync(join(root, ".rolebox"), { recursive: true });
      },
      args: () => ["memory", "export", "--format", "json"],
      verify: (stdout) => {
        expect(JSON.parse(stdout)).toEqual([]);
      },
    },
    {
      name: "bench baseline list",
      setup: () => {},
      args: () => ["bench", "baseline", "list"],
      verify: (stdout) => {
        expect(JSON.parse(stdout)).toEqual([]);
      },
    },
  ];

  for (const cacheState of ["fresh", "expired"] as const) {
    it.each(cases)(`$name keeps stdout pure JSON with a ${cacheState} version cache`, ({ setup, args, verify }) => {
      const env = envFor();
      if (cacheState === "fresh") setFreshCache(env);
      else setExpiredCache(env);
      setup(env);

      const result = runRoleboxCli(args(), { cwd: root, env });

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("Update available");
      expect(result.stderr).not.toContain("Update available");
      verify(result.stdout);
    });
  }

  async function runMcpInitialize(env: NodeJS.ProcessEnv): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }> {
    const child = spawnProcess(["node", CLI_ENTRY, "mcp"], {
      cwd: root,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "cli-contract-test", version: "1.0" },
      },
    })}\n`);
    child.stdin.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error("mcp initialize did not exit"));
      }, 25_000);
    });
    try {
      const [exitCode, stdout, stderr] = await Promise.race([
        Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]),
        deadline,
      ]);
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }

  for (const cacheState of ["fresh", "expired"] as const) {
    it(`stdio mcp keeps stdout pure JSON-RPC with a ${cacheState} version cache`, async () => {
      const env = envFor();
      if (cacheState === "fresh") setFreshCache(env);
      else setExpiredCache(env);

      const result = await runMcpInitialize(env);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("Update available");
      const lines = result.stdout.trim().split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(1);
      let initializeResponse: { id: number; result?: { serverInfo?: { name?: string } } } | undefined;
      for (const line of lines) {
        const parsed = JSON.parse(line) as { id?: number; result?: { serverInfo?: { name?: string } } };
        if (parsed.id === 1) initializeResponse = parsed as typeof initializeResponse;
      }
      expect(initializeResponse?.result?.serverInfo?.name).toBe("rolebox");
      expect(result.stdout).not.toContain("Update available");
    }, 35_000);
  }
});

// ── Update notice routing, opt-out and cleanup ──────────────────────

describe("update notice behavior", () => {
  it("writes the notice only to stderr in an interactive terminal and keeps stdout JSON", () => {
    const env = interactiveEnv({ NO_COLOR: "1" });
    setFreshCache(env);
    writeLock(env, []);

    const result = runTtyFixture(["status", "--json"], env);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    expect(result.stdout).not.toContain("Update available");
    expect(result.stderr).toContain("Update available!");
    expect(result.stderr).toContain("9.9.999");
    expect(result.stderr).toContain("npm install rolebox");
    expect(result.stderr).not.toContain("\u001b");
  });

  it("uses ANSI styling only when color is allowed and stdout stays JSON", () => {
    const env = interactiveEnv();
    setFreshCache(env);
    writeLock(env, []);

    const result = runTtyFixture(["status", "--json"], env);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    expect(result.rawStderr).toContain("\u001b[");
    expect(result.rawStdout).not.toContain("Update available");
    expect(result.rawStdout).not.toContain("\u001b[");
  });

  it.each([
    { name: "non-TTY", overrides: {}, tty: false },
    { name: "ROLEBOX_NO_UPDATE_CHECK", overrides: { ROLEBOX_NO_UPDATE_CHECK: "1" }, tty: true },
    { name: "CI", overrides: { CI: "1" }, tty: true },
    { name: "TERM=dumb", overrides: { TERM: "dumb" }, tty: true },
  ])("is silent for $name", ({ overrides, tty }) => {
    const env = interactiveEnv(overrides);
    setFreshCache(env);
    writeLock(env, []);
    const result = tty
      ? runTtyFixture(["status", "--json"], env)
      : runRoleboxCli(["status", "--json"], { cwd: root, env });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(() => JSON.parse(result.stdout)).not.toThrow();
    expect(result.stdout).not.toContain("Update available");
    expect(result.stderr).not.toContain("Update available");
  });

  it("runs cleanup after a failing command that returns via process.exitCode", () => {
    const env = interactiveEnv({ NO_COLOR: "1" });
    setFreshCache(env);
    mkdirSync(join(root, ".rolebox"), { recursive: true });

    const result = runTtyFixture(["memory", "show", "missing-entry"], env);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Memory not found: missing-entry");
    // The update notice is emitted by the CLI cleanup after the command fails.
    expect(result.stderr).toContain("Update available!");
  });

  it("runs cleanup after a thrown error and still keeps stdout machine-readable", async () => {
    const env = interactiveEnv({ NO_COLOR: "1" });
    setFreshCache(env);
    const roleDir = writeRole(env, "hub", "checked-role", "1.0.0", "name: Checked\n");
    expect(await computeIntegrity(roleDir)).toMatch(/^sha256-/);
    writeLock(env, [{
      ...lockEntry("checked-role", "hub"),
      integrity: "sha256-wrong",
    }]);

    const failedCheck = runTtyFixture(["info", "checked-role", "--check", "--json"], env);
    expect(failedCheck.exitCode).toBe(1);
    expect(() => JSON.parse(failedCheck.stdout)).not.toThrow();
    expect(JSON.parse(failedCheck.stdout).integrityCheck.passed).toBe(false);
    expect(failedCheck.stdout).not.toContain("Update available");
    expect(failedCheck.stderr).toContain("Update available!");

    const thrown = runTtyFixture(["info", "missing-role"], env);
    expect(thrown.exitCode).toBe(1);
    expect(thrown.stderr).toContain('Error: Role "missing-role" is not installed');
    expect(thrown.stderr).toContain("Update available!");
  });
});

// ── Clean error rendering ───────────────────────────────────────────

describe("clean CLI error rendering", () => {
  it("prints unknown options as one clean line without stack or cause", () => {
    const result = runRoleboxCli(["checkpoint", "list", "--bogus"], {
      cwd: root,
      env: envFor(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("Error: Unknown option --bogus");
    expect(result.stderr).not.toContain("[cause]");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("escapes hostile option text and keeps raw controls out of stderr", () => {
    const result = runRoleboxCli(["checkpoint", "list", "--bogus\u001b[2J"], {
      cwd: root,
      env: envFor(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.rawStderr).not.toMatch(RAW_CONTROL_RE);
    expect(result.rawStderr).not.toContain("\u001b[2J");
    expect(result.stderr).toContain("Error: Unknown option --bogus\\x1B[2J");
  });

  it("renders nested-cause errors as one sanitized line without [cause] or stack", () => {
    const hostileUrl = "https://user:EXAMPLE_SECRET@example.com/a/../b\u001b[31m";
    const result = runRoleboxCli(["registry", "add", hostileUrl], {
      cwd: root,
      env: envFor(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Error: invalid registry URL");
    expect(result.stderr).toContain("***@example.com");
    expect(result.stderr).toContain("contains a '.' or '..' segment");
    expect(result.stderr).not.toContain("EXAMPLE_SECRET");
    expect(result.stderr).not.toContain("[cause]");
    expect(result.stderr).not.toMatch(/\n\s+at /);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect(result.rawStderr).not.toMatch(RAW_CONTROL_RE);
  });

  it("does not double-escape citty CLIError coloring on a colored terminal", () => {
    const env = interactiveEnv({ NO_COLOR: undefined, TERM: "xterm-256color" });
    const result = runRoleboxCli(
      ["bench", "init", join(root, "bench-out"), "--template", "bogus"],
      { cwd: root, env },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "Error: Invalid value for argument: --template (bogus). Expected one of: response, code-fix, full-chain.",
    );
    // citty colors its message; the CLI strips that styling before escaping so
    // it never becomes literal `\x1B` text.
    expect(result.stderr).not.toContain("\\x1B");
    expect(result.rawStderr).not.toContain("\u001b");
    expect(result.stderr).toContain("USAGE");
    expect(existsSync(join(root, "bench-out"))).toBe(false);
  });

  it("prints CLIError usage to stderr for missing required positionals", () => {
    const result = runRoleboxCli(["registry", "remove"], {
      cwd: root,
      env: envFor(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Error: Missing required positional argument: NAME");
    expect(result.stderr).toContain("USAGE registry remove");
    expect(result.stderr).toContain("<NAME>");
    expect(result.stderr).not.toContain("[cause]");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("renders unknown commands as a clean error plus usage", () => {
    const result = runRoleboxCli(["not-a-command"], {
      cwd: root,
      env: envFor(),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Error: Unknown command not-a-command");
    expect(result.stderr).toContain("USAGE");
    expect(result.stderr).not.toContain("[cause]");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });
});

// ── Exit codes for partial/total command failures ───────────────────

describe("CLI failure exit codes", () => {
  it("update exits 1 for a missing specific role without a stack", () => {
    const env = envFor();
    const result = runRoleboxCli(["update", "ghost-role"], { cwd: root, env });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Role 'ghost-role' is not installed.");
    expect(result.stderr).not.toContain("[cause]");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("update exits 1 when a locked role's registry is no longer configured", () => {
    const env = envFor();
    writeLock(env, [lockEntry("orphan-role", "deleted-registry")]);
    const result = runRoleboxCli(["update"], { cwd: root, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not found in config");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("search exits 1 when a registry fetch fails and keeps stdout result text", () => {
    const env = envFor();
    writeConfig(env, [{ name: "oh-my-role", url: "not-a-url" }]);
    const result = runRoleboxCli(["search"], { cwd: root, env });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("No roles found in any registry.");
    expect(result.stderr).toContain("Warning: could not fetch registry");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("sync exits 1 after printing the summary when a role source is missing", () => {
    const env = envFor();
    writeLock(env, [lockEntry("missing-source-role", "hub")]);
    const result = runRoleboxCli(["sync", "opencode"], { cwd: root, env });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Synced 0 roles to opencode, 1 skipped");
    expect(result.stderr).toContain("source for 'missing-source-role' not found");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it("status --check-updates exits 1 after printing JSON when a source check fails", () => {
    const env = envFor();
    writeConfig(env, [{ name: "oh-my-role", url: "not-a-url" }]);
    writeLock(env, [lockEntry("checked-role", "oh-my-role")]);

    const result = runRoleboxCli(["status", "--check-updates", "--json"], { cwd: root, env });

    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.roles).toHaveLength(1);
    expect(parsed.roles[0].role).toBe("checked-role");
    expect(result.stderr).toContain("could not check oh-my-role for role updates");
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });
});
