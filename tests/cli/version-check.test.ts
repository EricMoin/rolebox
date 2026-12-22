/**
 * Update-notice eligibility, formatting and non-blocking cache refresh.
 *
 * The CLI must never write the notice to stdout, must stay silent outside an
 * interactive terminal, must honor opt-outs, and must never await the network
 * on the command path.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runWithModuleLog } from "../helpers/module-load-log.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VERSION_CHECK_URL = new URL("../../src/cli/version-check.ts", import.meta.url).href;

const ENV_KEYS = [
  "ROLEBOX_NO_UPDATE_CHECK",
  "CI",
  "TERM",
  "NO_COLOR",
  "TEST",
  "ROLEBOX_DATA_DIR",
  "ROLEBOX_CONFIG_DIR",
] as const;

let tmpDir: string;
let savedEnv: Record<string, string | undefined>;
let savedStderrIsTTY: PropertyDescriptor | undefined;

function cacheFile(): string {
  return join(tmpDir, "data", "cache", "version-check.json");
}

function writeCache(content: unknown): void {
  mkdirSync(join(tmpDir, "data", "cache"), { recursive: true });
  writeFileSync(
    cacheFile(),
    typeof content === "string" ? content : JSON.stringify(content),
    "utf8",
  );
}

function setInteractiveEnv(overrides: Record<string, string | undefined> = {}): void {
  delete process.env.CI;
  delete process.env.TEST;
  delete process.env.NO_COLOR;
  delete process.env.ROLEBOX_NO_UPDATE_CHECK;
  process.env.TERM = "xterm-256color";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeEach(() => {
  vi.resetModules();
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-version-check-"));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.ROLEBOX_DATA_DIR = join(tmpDir, "data");
  process.env.ROLEBOX_CONFIG_DIR = join(tmpDir, "config");
  savedStderrIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", {
    value: true,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedStderrIsTTY) {
    Object.defineProperty(process.stderr, "isTTY", savedStderrIsTTY);
  } else {
    delete (process.stderr as { isTTY?: boolean }).isTTY;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("version-check module dependencies", () => {
  it("imports no CLI command module and no platform/runtime graph", () => {
    const probe = runWithModuleLog({
      args: [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(VERSION_CHECK_URL)});`,
      ],
      cwd: REPO_ROOT,
      env: { ...process.env },
      logFile: join(tmpDir, "module-load.log"),
    });

    expect(probe.result.exitCode, probe.result.stderr.toString("utf-8")).toBe(0);
    expect(probe.urls.some((url) => url.includes("/src/cli/version-check.ts"))).toBe(true);
    expect(probe.commandModules).toEqual([]);
    expect(probe.runtimeGraphModules).toEqual([]);
  });

  it("imports when an unrelated platform adapter cannot resolve", () => {
    const probe = runWithModuleLog({
      args: [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(VERSION_CHECK_URL)});`,
      ],
      cwd: REPO_ROOT,
      env: { ...process.env },
      logFile: join(tmpDir, "module-load-blocked.log"),
      blockModule: "/src/platform/adapters/codex/installation/sync.ts",
    });

    expect(probe.result.exitCode, probe.result.stderr.toString("utf-8")).toBe(0);
    expect(probe.commandModules).toEqual([]);
    expect(probe.runtimeGraphModules).toEqual([]);
  });
});

describe("update notice eligibility", () => {
  it("disables the notice for any non-empty ROLEBOX_NO_UPDATE_CHECK value", async () => {
    const mod = await import("../../src/cli/version-check.ts");
    expect(mod.UPDATE_CHECK_DISABLE_ENV).toBe("ROLEBOX_NO_UPDATE_CHECK");
    expect(mod.isUpdateCheckDisabled({})).toBe(false);
    expect(mod.isUpdateCheckDisabled({ ROLEBOX_NO_UPDATE_CHECK: "" })).toBe(false);
    for (const value of ["1", "0", "false", "yes"]) {
      expect(mod.isUpdateCheckDisabled({ ROLEBOX_NO_UPDATE_CHECK: value }), value).toBe(true);
    }
  });

  it("shows only on an interactive terminal, not CI/dumb/opt-out", async () => {
    const mod = await import("../../src/cli/version-check.ts");
    expect(mod.shouldShowUpdateNotice({}, true)).toBe(true);
    expect(mod.shouldShowUpdateNotice({ TERM: "xterm-256color" }, true)).toBe(true);
    expect(mod.shouldShowUpdateNotice({}, false)).toBe(false);
    expect(mod.shouldShowUpdateNotice({ CI: "1" }, true)).toBe(false);
    expect(mod.shouldShowUpdateNotice({ CI: "true" }, true)).toBe(false);
    expect(mod.shouldShowUpdateNotice({ TERM: "dumb" }, true)).toBe(false);
    expect(mod.shouldShowUpdateNotice({ ROLEBOX_NO_UPDATE_CHECK: "1" }, true)).toBe(false);
  });

  it("disables ANSI styling with NO_COLOR", async () => {
    const mod = await import("../../src/cli/version-check.ts");
    expect(mod.isColorEnabled({})).toBe(true);
    expect(mod.isColorEnabled({ NO_COLOR: "1" })).toBe(false);
    expect(mod.isColorEnabled({ NO_COLOR: "0" })).toBe(false);
  });
});

describe("formatUpdateNotice", () => {
  it("returns null when the latest version is not newer", async () => {
    const mod = await import("../../src/cli/version-check.ts");
    expect(mod.formatUpdateNotice("2.8.0", "2.8.0", { color: false })).toBeNull();
    expect(mod.formatUpdateNotice("2.8.0", "2.7.9", { color: false })).toBeNull();
    expect(mod.formatUpdateNotice("2.8.0", "2.8.1", { color: false })).not.toBeNull();
  });

  it("renders the plain notice without ANSI when color is disabled", async () => {
    const mod = await import("../../src/cli/version-check.ts");
    const notice = mod.formatUpdateNotice("2.8.0", "9.9.9", { color: false });
    expect(notice).toBe(
      "\nUpdate available! 2.8.0 \u2192 9.9.9\nRun `npm install rolebox` to update\n\n",
    );
    expect(notice).not.toContain("\u001b");
    expect(mod.formatUpdateNotice("2.8.0", "9.9.9", { color: true })).toContain("\u001b[");
  });

  it("styles the notice by default and escapes/bounds hostile version text", async () => {
    const mod = await import("../../src/cli/version-check.ts");
    const hostile = mod.formatUpdateNotice("2.8.0", "9.9.9\u001b[31m", {});
    expect(hostile).not.toBeNull();
    expect(hostile).toContain("\u001b[");
    expect(hostile).toContain("9.9.9\\x1B[31m");
    expect(hostile).not.toContain("9.9.9\u001b[31m");
    // The escaped newline never creates extra box lines.
    const withNewline = mod.formatUpdateNotice("2.8.0", "9.9.9\n\u001b[31m", {});
    expect(withNewline).not.toBeNull();
    expect(withNewline).not.toContain("9.9.9\n");
    expect(withNewline).toContain("9.9.9\\x0A\\x1B[31m");
    expect(hostile!.split("\n")).toHaveLength(withNewline!.split("\n").length);

    const long = mod.formatUpdateNotice("2.8.0", "9".repeat(200), { color: false });
    expect(long).not.toBeNull();
    expect(long).toContain("\u2026");
    expect(long).not.toContain("9".repeat(50));
  });
});

describe("checkForUpdate", () => {
  it("writes a fresh-cache notice to stderr only, never stdout", async () => {
    setInteractiveEnv({ NO_COLOR: "1" });
    writeCache({ latestVersion: "9.9.9", checkedAt: new Date().toISOString() });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const { checkForUpdate } = await import("../../src/cli/version-check.ts");
    const returned = checkForUpdate("2.8.0");

    expect(returned).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]![0])).toBe(
      "\nUpdate available! 2.8.0 \u2192 9.9.9\nRun `npm install rolebox` to update\n\n",
    );
  });

  it("keeps ANSI styling when NO_COLOR is unset", async () => {
    setInteractiveEnv();
    writeCache({ latestVersion: "9.9.9", checkedAt: new Date().toISOString() });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { checkForUpdate } = await import("../../src/cli/version-check.ts");
    checkForUpdate("2.8.0");

    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]![0])).toContain("\u001b[");
  });

  it("is silent on non-TTY stdin and respects CI/dumb/NO_UPDATE opt-outs", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeCache({ latestVersion: "9.9.9", checkedAt: new Date().toISOString() });
    const { checkForUpdate } = await import("../../src/cli/version-check.ts");

    Object.defineProperty(process.stderr, "isTTY", {
      value: false,
      configurable: true,
      writable: true,
    });
    setInteractiveEnv();
    checkForUpdate("2.8.0");
    expect(write).not.toHaveBeenCalled();

    Object.defineProperty(process.stderr, "isTTY", {
      value: true,
      configurable: true,
      writable: true,
    });
    for (const overrides of [
      { CI: "1" },
      { TERM: "dumb" },
      { ROLEBOX_NO_UPDATE_CHECK: "1" },
      { ROLEBOX_NO_UPDATE_CHECK: "0" },
    ]) {
      setInteractiveEnv(overrides);
      checkForUpdate("2.8.0");
    }
    expect(write).not.toHaveBeenCalled();
  });

  it("does not announce a cache that is not newer than the running version", async () => {
    setInteractiveEnv();
    writeCache({ latestVersion: "2.8.0", checkedAt: new Date().toISOString() });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { checkForUpdate } = await import("../../src/cli/version-check.ts");
    checkForUpdate("2.8.0");
    expect(write).not.toHaveBeenCalled();
  });

  it("schedules a detached refresh for an expired cache without waiting on the network", async () => {
    const on = vi.fn();
    const unref = vi.fn();
    const spawn = vi.fn(() => ({ on, unref }));
    vi.doMock("node:child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:child_process")>()),
      spawn,
    }));
    setInteractiveEnv();
    writeCache({
      latestVersion: "9.9.9",
      checkedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const { checkForUpdate } = await import("../../src/cli/version-check.ts");
    const returned = checkForUpdate("2.8.0");

    expect(returned).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command).toBe(process.execPath);
    expect(args[0]).toBe("-e");
    expect(args[1]).toContain("ROLEBOX_UPDATE_CACHE_FILE");
    expect(args[1]).toContain("fetch(");
    expect(options.detached).toBe(true);
    expect(options.stdio).toBe("ignore");
    expect((options.env as NodeJS.ProcessEnv).ROLEBOX_UPDATE_CACHE_FILE).toBe(cacheFile());
    expect((options.env as NodeJS.ProcessEnv).ROLEBOX_UPDATE_REGISTRY_URL).toBe(
      "https://registry.npmjs.org/rolebox/latest",
    );
    expect((options.env as NodeJS.ProcessEnv).ROLEBOX_UPDATE_TIMEOUT_MS).toBe("3000");
    // The helper must be detached AND unref'd so a slow refresh never keeps
    // the CLI process alive after the command finishes.
    expect(on).toHaveBeenCalledWith("error", expect.any(Function));
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("treats malformed or invalid cache files as stale and does not refresh when non-interactive", async () => {
    const spawn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    vi.doMock("node:child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:child_process")>()),
      spawn,
    }));
    setInteractiveEnv();
    const { checkForUpdate } = await import("../../src/cli/version-check.ts");

    for (const content of [
      "{not json",
      JSON.stringify({ latestVersion: "", checkedAt: new Date().toISOString() }),
      JSON.stringify({ latestVersion: "x".repeat(200), checkedAt: new Date().toISOString() }),
      JSON.stringify({ latestVersion: "9.9.9", checkedAt: 42 }),
    ]) {
      spawn.mockClear();
      writeCache(content);
      checkForUpdate("2.8.0");
      expect(spawn, content).toHaveBeenCalledTimes(1);
    }

    spawn.mockClear();
    writeCache({ latestVersion: "9.9.9", checkedAt: new Date(0).toISOString() });
    Object.defineProperty(process.stderr, "isTTY", {
      value: false,
      configurable: true,
      writable: true,
    });
    checkForUpdate("2.8.0");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not schedule a refresh when the opt-out disables update checks", async () => {
    const spawn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    vi.doMock("node:child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:child_process")>()),
      spawn,
    }));
    setInteractiveEnv({ ROLEBOX_NO_UPDATE_CHECK: "1" });
    writeCache({ latestVersion: "9.9.9", checkedAt: new Date(0).toISOString() });
    const { checkForUpdate } = await import("../../src/cli/version-check.ts");
    checkForUpdate("2.8.0");
    expect(spawn).not.toHaveBeenCalled();
  });
});
