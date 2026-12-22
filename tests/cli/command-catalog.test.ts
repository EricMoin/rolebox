import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createStaticTopLevelSubCommands,
  createTopLevelSubCommands,
  isTopLevelCommandName,
  TOP_LEVEL_COMMANDS,
} from "../../src/cli/command-catalog.ts";
import { isolatedCliEnv } from "../helpers/cli-process.ts";
import { runWithModuleLog } from "../helpers/module-load-log.ts";

const CLI_ENTRY = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as {
    version: string;
  }
).version;
const BENCH_FRAGMENT = "/src/cli/commands/bench.ts";

function withRoot<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "rolebox-lazy-loading-"));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runCliProbe(
  root: string,
  cliArgs: readonly string[],
  options: { blockModule?: string } = {},
) {
  return runWithModuleLog({
    args: [CLI_ENTRY, ...cliArgs],
    cwd: root,
    env: isolatedCliEnv(root),
    logFile: join(root, "module-load.log"),
    ...(options.blockModule !== undefined ? { blockModule: options.blockModule } : {}),
  });
}

describe("command catalog metadata", () => {
  it("matches every lazy command module's meta name and description", async () => {
    const names = TOP_LEVEL_COMMANDS.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("init");
    expect(names).toContain("bench");

    for (const entry of TOP_LEVEL_COMMANDS) {
      expect(typeof entry.load).toBe("function");
      expect(entry.description.length).toBeGreaterThan(0);
      const command = await entry.load();
      const meta = await (typeof command.meta === "function" ? command.meta() : command.meta);
      expect(meta?.name, entry.name).toBe(entry.name);
      expect(meta?.description, entry.name).toBe(entry.description);
    }

    const loaders = createTopLevelSubCommands();
    const freshLoaders = createTopLevelSubCommands();
    expect(loaders).not.toBe(freshLoaders);
    expect(Object.keys(loaders)).toEqual(names);

    const staticCommands = createStaticTopLevelSubCommands();
    expect(Object.keys(staticCommands)).toEqual(names);
    for (const name of names) {
      expect(staticCommands[name]?.meta, name).toMatchObject({ name });
      expect(staticCommands[name]?.run, name).toBeUndefined();
      expect(staticCommands[name]?.subCommands, name).toBeUndefined();
      expect(isTopLevelCommandName(name), name).toBe(true);
    }
    expect(isTopLevelCommandName("not-a-command")).toBe(false);
  });
});

describe("root static help/version paths stay lazy", () => {
  it.each([
    { args: ["--help"], exitCode: 0, kind: "help" as const },
    { args: ["-h"], exitCode: 0, kind: "help" as const },
    { args: ["--version"], exitCode: 0, kind: "version" as const },
    { args: ["-v"], exitCode: 0, kind: "version" as const },
  ])("$args loads no command module", ({ args, exitCode, kind }) => {
    withRoot((root) => {
      const probe = runCliProbe(root, args);
      const stdout = probe.result.stdout.toString("utf-8");
      const stderr = probe.result.stderr.toString("utf-8");

      expect(probe.urls.some((url) => url.endsWith("/src/cli/main.ts"))).toBe(true);
      expect(probe.result.exitCode, stderr).toBe(exitCode);
      expect(stderr).toBe("");
      expect(probe.commandModules).toEqual([]);
      expect(probe.runtimeGraphModules).toEqual([]);
      if (kind === "help") {
        expect(stdout).toContain("USAGE rolebox");
        expect(stdout).toContain("status");
      } else {
        expect(stdout.trim()).toBe(PACKAGE_VERSION);
      }
    });
  });

  it("unknown root command loads no command module and prints one clean error", () => {
    withRoot((root) => {
      const probe = runCliProbe(root, ["not-a-command"]);
      const stdout = probe.result.stdout.toString("utf-8");
      const stderr = probe.result.stderr.toString("utf-8");

      expect(probe.urls.some((url) => url.endsWith("/src/cli/main.ts"))).toBe(true);
      expect(probe.result.exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("Error: Unknown command not-a-command");
      expect(stderr).toContain("USAGE rolebox");
      expect(stderr).not.toContain("[cause]");
      expect(stderr).not.toMatch(/\n\s+at /);
      expect(probe.commandModules).toEqual([]);
      expect(probe.runtimeGraphModules).toEqual([]);
    });
  });
});

describe("selected commands that do not use the platform runtime stay free of it", () => {
  it.each([
    {
      args: ["list", "--json"],
      module: "list.ts",
      verify: (stdout: string) => {
        expect(() => JSON.parse(stdout)).not.toThrow();
      },
    },
    {
      args: ["logs", "--help"],
      module: "logs.ts",
      verify: (stdout: string) => {
        expect(stdout).toContain("USAGE rolebox logs");
      },
    },
    {
      args: ["checkpoint", "--help"],
      module: "checkpoint.ts",
      verify: (stdout: string) => {
        expect(stdout).toContain("USAGE rolebox checkpoint");
      },
    },
  ])("$args loads no platform/runtime graph", ({ args, module, verify }) => {
    withRoot((root) => {
      const probe = runCliProbe(root, args);
      const stdout = probe.result.stdout.toString("utf-8");
      const stderr = probe.result.stderr.toString("utf-8");

      expect(probe.urls.some((url) => url.endsWith("/src/cli/main.ts"))).toBe(true);
      expect(probe.result.exitCode, stderr).toBe(0);
      expect(stderr).toBe("");
      expect(probe.commandModules.filter((loaded) => !loaded.includes("/"))).toEqual([module]);
      expect(probe.runtimeGraphModules).toEqual([]);
      verify(stdout);
    });
  });
});

describe("selected commands load only their own module", () => {
  it.each([
    { args: ["list", "--json"], module: "list.ts", json: true },
    { args: ["status", "--json"], module: "status.ts", json: true },
    { args: ["status", "--help"], module: "status.ts", json: false },
  ])("$args loads only $module", ({ args, module, json }) => {
    withRoot((root) => {
      const probe = runCliProbe(root, args);
      const stdout = probe.result.stdout.toString("utf-8");
      const stderr = probe.result.stderr.toString("utf-8");

      expect(probe.urls.some((url) => url.endsWith("/src/cli/main.ts"))).toBe(true);
      expect(probe.result.exitCode, stderr).toBe(0);
      expect(stderr).toBe("");
      expect(probe.commandModules).toEqual([module]);
      if (json) expect(() => JSON.parse(stdout)).not.toThrow();
      else expect(stdout).toContain("USAGE rolebox status");
    });
  });
});

describe("an unrelated failing lazy loader is isolated", () => {
  it.each([
    {
      label: "--help",
      args: ["--help"],
      exitCode: 0,
      modules: [] as string[],
      verify: (stdout: string, stderr: string) => {
        expect(stdout).toContain("USAGE rolebox");
        expect(stderr).toBe("");
      },
    },
    {
      label: "--version",
      args: ["--version"],
      exitCode: 0,
      modules: [] as string[],
      verify: (stdout: string, stderr: string) => {
        expect(stdout.trim()).toBe(PACKAGE_VERSION);
        expect(stderr).toBe("");
      },
    },
    {
      label: "unknown command",
      args: ["not-a-command"],
      exitCode: 1,
      modules: [] as string[],
      verify: (stdout: string, stderr: string) => {
        expect(stdout).toBe("");
        expect(stderr).toContain("Error: Unknown command not-a-command");
        expect(stderr).not.toContain("blocked module load");
      },
    },
    {
      label: "status command",
      args: ["status", "--json"],
      exitCode: 0,
      modules: ["status.ts"],
      verify: (stdout: string, stderr: string) => {
        expect(stderr).toBe("");
        expect(() => JSON.parse(stdout)).not.toThrow();
      },
    },
  ])(
    "$label still works when the unrelated bench loader is blocked",
    ({ args, exitCode, modules, verify }) => {
      withRoot((root) => {
        const probe = runCliProbe(root, args, { blockModule: BENCH_FRAGMENT });
        const stdout = probe.result.stdout.toString("utf-8");
        const stderr = probe.result.stderr.toString("utf-8");

        expect(probe.urls.some((url) => url.endsWith("/src/cli/main.ts"))).toBe(true);
        expect(probe.result.exitCode, stderr).toBe(exitCode);
        expect(probe.commandModules).toEqual(modules);
        verify(stdout, stderr);
      });
    },
  );

  it("the blocked loader itself fails cleanly when its command is selected", () => {
    withRoot((root) => {
      const probe = runCliProbe(root, ["bench", "--help"], {
        blockModule: BENCH_FRAGMENT,
      });
      const stdout = probe.result.stdout.toString("utf-8");
      const stderr = probe.result.stderr.toString("utf-8");

      expect(probe.result.exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(`Error: blocked module load: ${BENCH_FRAGMENT}`);
      expect(stderr).not.toContain("[cause]");
      expect(stderr).not.toMatch(/\n\s+at /);
      expect(probe.commandModules).toEqual(["bench.ts"]);
    });
  });
});

describe("static root paths ignore a failing platform runtime module", () => {
  const PLATFORM_ADAPTER_FRAGMENT = "/src/platform/adapters/codex/installation/sync.ts";

  it.each([
    {
      label: "--help",
      args: ["--help"],
      exitCode: 0,
      verify: (stdout: string, stderr: string) => {
        expect(stdout).toContain("USAGE rolebox");
        expect(stderr).toBe("");
      },
    },
    {
      label: "--version",
      args: ["--version"],
      exitCode: 0,
      verify: (stdout: string, stderr: string) => {
        expect(stdout.trim()).toBe(PACKAGE_VERSION);
        expect(stderr).toBe("");
      },
    },
    {
      label: "unknown command",
      args: ["not-a-command"],
      exitCode: 1,
      verify: (stdout: string, stderr: string) => {
        expect(stdout).toBe("");
        expect(stderr).toContain("Error: Unknown command not-a-command");
      },
    },
  ])(
    "$label works when an unrelated platform adapter cannot load",
    ({ args, exitCode, verify }) => {
      withRoot((root) => {
        const probe = runCliProbe(root, args, { blockModule: PLATFORM_ADAPTER_FRAGMENT });
        const stdout = probe.result.stdout.toString("utf-8");
        const stderr = probe.result.stderr.toString("utf-8");

        expect(probe.result.exitCode, stderr).toBe(exitCode);
        expect(probe.runtimeGraphModules).toEqual([]);
        expect(stderr).not.toContain("blocked module load");
        verify(stdout, stderr);
      });
    },
  );
});
