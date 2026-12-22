import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { dump as dumpYaml, load as parseYaml } from "js-yaml";
import {
  runInteractive,
  runNonInteractive,
  type ConfigPrompts,
} from "../../../src/cli/commands/config.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

interface SelectOption { value: string; label: string; hint?: string }
interface SelectOptions { message: string; options: SelectOption[] }
interface TextOptions { message: string; validate?: (value?: string) => string | undefined }

interface PromptRecorder {
  prompts: ConfigPrompts;
  selects: SelectOptions[];
  texts: TextOptions[];
  logs: Array<{ method: string; message: string }>;
  outros: string[];
  cancels: string[];
}

function makePrompts(options: {
  select?: (opts: SelectOptions, index: number) => string | symbol;
  text?: (opts: TextOptions, index: number) => string | symbol;
}): PromptRecorder {
  const selects: SelectOptions[] = [];
  const texts: TextOptions[] = [];
  const logs: Array<{ method: string; message: string }> = [];
  const outros: string[] = [];
  const cancels: string[] = [];
  const log = (method: string) => (message: unknown) => {
    logs.push({ method, message: String(message) });
  };
  const prompts = {
    intro: () => {},
    outro: (message: string) => { outros.push(String(message)); },
    cancel: (message?: string) => { cancels.push(String(message ?? "")); },
    confirm: async () => true,
    spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
    isCancel: (value: unknown) => typeof value === "symbol",
    select: async (opts: SelectOptions) => {
      selects.push(opts);
      return options.select ? options.select(opts, selects.length - 1) : Symbol("cancelled");
    },
    text: async (opts: TextOptions) => {
      texts.push(opts);
      return options.text ? options.text(opts, texts.length - 1) : "";
    },
    log: {
      error: log("error"),
      info: log("info"),
      success: log("success"),
      message: log("message"),
      step: log("step"),
      warn: log("warn"),
      debug: log("debug"),
    },
  } as unknown as ConfigPrompts;
  return { prompts, selects, texts, logs, outros, cancels };
}

function optionValue(opts: SelectOptions, labelPrefix: string): string {
  const found = opts.options.find((option) => option.label.startsWith(labelPrefix));
  if (!found) throw new Error(`no option labelled ${labelPrefix}; got ${opts.options.map((o) => o.label).join(", ")}`);
  return found.value;
}

function hasOptionLabel(opts: SelectOptions, labelPrefix: string): boolean {
  return opts.options.some((option) => option.label.startsWith(labelPrefix));
}

function chooseByMessage(
  opts: SelectOptions,
  choice: "keep" | "apply-all" | "custom",
): string {
  if (opts.message.startsWith("Configure subagents")) {
    return optionValue(opts, "Apply one model");
  }
  if (choice === "keep") return optionValue(opts, "Keep current");
  if (choice === "custom") return optionValue(opts, "Custom");
  throw new Error(`unexpected select: ${opts.message}`);
}

let tmpDir: string;
let projectDir: string;
let roleDir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-config-cmd-"));
  projectDir = join(tmpDir, "project");
  roleDir = join(projectDir, "roles", "my-role");
  mkdirSync(roleDir, { recursive: true });
  savedEnv = {};
  for (const key of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "HOME",
    "OPENCODE_CONFIG_DIR",
    "DSH_HOME",
    "PI_CODING_AGENT_DIR",
    "CODEX_HOME",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.XDG_CONFIG_HOME = tmpDir;
  process.env.XDG_DATA_HOME = tmpDir;
  process.env.HOME = join(tmpDir, "home");
  process.env.OPENCODE_CONFIG_DIR = join(tmpDir, "opencode-config");
  process.env.DSH_HOME = join(tmpDir, "dsh");
  process.env.PI_CODING_AGENT_DIR = join(tmpDir, "pi");
  process.env.CODEX_HOME = join(tmpDir, "codex");
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeRoleFile(relativePath: string, content: string): string {
  const path = join(roleDir, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf-8");
  return path;
}

function modelOf(path: string): string | undefined {
  return (parseYaml(readFileSync(path, "utf-8")) as Record<string, unknown>).model as string | undefined;
}

describe("config interactive flow (M12)", () => {
  it("keeps every file untouched when apply-all keeps a shared model", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\nmodel: root/model\n");
    const a = writeRoleFile("subagents/a/role.yaml", "name: A\nmodel: shared/model\n");
    const b = writeRoleFile("subagents/b/role.yaml", "name: B\nmodel: shared/model\n");
    const before = [root, a, b].map((path) => readFileSync(path, "utf-8"));
    const cwdBefore = process.cwd();

    const rec = makePrompts({
      select: (opts) => chooseByMessage(opts, "keep"),
    });
    await runInteractive(roleDir, "opencode", rec.prompts, projectDir);

    expect(process.cwd()).toBe(cwdBefore);
    expect([root, a, b].map((path) => readFileSync(path, "utf-8"))).toEqual(before);
    expect(rec.outros).toContain("No changes made.");
    expect(rec.logs.some((entry) => entry.method === "success")).toBe(false);
    // Primary, mode and apply-all prompts all ran; apply-all offered Keep current.
    expect(rec.selects).toHaveLength(3);
    expect(hasOptionLabel(rec.selects[2]!, "Keep current")).toBe(true);
  });

  it("does not offer Keep current for differing subagent models and writes both", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\nmodel: root/model\n");
    const a = writeRoleFile("subagents/a/role.yaml", "name: A\nmodel: a/model\n");
    const b = writeRoleFile("subagents/b/role.yaml", "name: B\nmodel: b/model\n");

    const rec = makePrompts({
      select: (opts, index) => {
        if (index === 0) return optionValue(opts, "Keep current");
        if (opts.message.startsWith("Configure subagents")) return optionValue(opts, "Apply one model");
        return optionValue(opts, "Custom");
      },
      text: () => "provider/unified",
    });
    await runInteractive(roleDir, "opencode", rec.prompts, projectDir);

    expect(hasOptionLabel(rec.selects[2]!, "Keep current")).toBe(false);
    expect(modelOf(root)).toBe("root/model");
    expect(modelOf(a)).toBe("provider/unified");
    expect(modelOf(b)).toBe("provider/unified");
    expect(rec.logs.some((entry) => entry.method === "success" && entry.message.includes("Updated 2"))).toBe(true);
  });

  it("writes nothing when a later prompt is cancelled", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\nmodel: root/model\n");
    const child = writeRoleFile("subagents/a/role.yaml", "name: A\nmodel: a/model\n");
    const before = readFileSync(root, "utf-8");
    const beforeChild = readFileSync(child, "utf-8");
    const cancel = Symbol("cancel");

    const rec = makePrompts({
      select: (opts, index) => {
        if (index === 0) return optionValue(opts, "Custom");
        return cancel;
      },
      text: () => "provider/new",
    });
    await runInteractive(roleDir, "opencode", rec.prompts, projectDir);

    expect(readFileSync(root, "utf-8")).toBe(before);
    expect(readFileSync(child, "utf-8")).toBe(beforeChild);
    expect(rec.cancels).toContain("Operation cancelled.");
    expect(rec.logs.some((entry) => entry.method === "success")).toBe(false);
  });

  it("rejects a custom model with control characters and leaves files untouched", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\nmodel: root/model\n");
    const before = readFileSync(root, "utf-8");
    const rec = makePrompts({
      select: (opts) => optionValue(opts, "Custom"),
      text: () => "bad\nmodel",
    });
    const err = await runInteractive(roleDir, "opencode", rec.prompts, projectDir).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/Invalid model identifier/);
    expect((err as Error).message).toContain("bad\\x0Amodel");
    expect((err as Error).message).not.toContain("bad\nmodel");
    expect(readFileSync(root, "utf-8")).toBe(before);
  });

  it("escapes role names and current model in prompt text", async () => {
    writeRoleFile("role.yaml", 'name: "Bad\\x1BName"\nmodel: "old\\x1Bmodel"\n');
    const rec = makePrompts({
      select: (opts) => optionValue(opts, "Keep current"),
    });
    await runInteractive(roleDir, "opencode", rec.prompts, projectDir);
    const prompt = rec.selects[0]!;
    expect(prompt.message).not.toContain("\u001b");
    expect(prompt.message).toContain("Bad\\x1BName");
    const keep = prompt.options.find((option) => option.label.startsWith("Keep current"))!;
    expect(keep.hint).not.toContain("\u001b");
    expect(keep.hint).toContain("old\\x1Bmodel");
  });

  it("uses projectDir for relative paths and never chdirs on success", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\n# keep me\nmodel: old/model\n");
    const cwdBefore = process.cwd();
    const rec = makePrompts({
      select: (opts) => optionValue(opts, "Custom"),
      text: () => "provider/new",
    });
    await runInteractive(roleDir, "opencode", rec.prompts, projectDir);
    expect(process.cwd()).toBe(cwdBefore);
    expect(modelOf(root)).toBe("provider/new");
    expect(readFileSync(root, "utf-8")).toContain("# keep me");
    const expectedRel = relative(projectDir, root);
    const combined = rec.logs.map((entry) => entry.message).join("\n");
    expect(combined).toContain(expectedRel);
    expect(combined).not.toContain(projectDir);
  });

  it("uses projectDir for the no-role error path", async () => {
    const emptyRole = join(projectDir, "roles", "empty-role");
    mkdirSync(emptyRole, { recursive: true });
    const rec = makePrompts({});
    await runInteractive(emptyRole, "opencode", rec.prompts, projectDir);
    const error = rec.logs.find((entry) => entry.method === "error")!;
    expect(error.message).toContain(relative(projectDir, emptyRole));
    expect(error.message).not.toContain(projectDir);
  });
});

describe("config non-interactive flow (M12)", () => {
  it("updates all files and reports project-relative paths", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\n# keep\nmodel: old/model\n");
    const child = writeRoleFile("subagents/a/role.yaml", "name: Child\nmodel: old/model\n");
    const cwdBefore = process.cwd();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    try {
      await runNonInteractive(roleDir, "  provider/new  ", false, projectDir);
    } finally {
      spy.mockRestore();
    }
    expect(process.cwd()).toBe(cwdBefore);
    expect(modelOf(root)).toBe("provider/new");
    expect(modelOf(child)).toBe("provider/new");
    expect(readFileSync(root, "utf-8")).toContain("# keep");
    const output = logs.join("\n");
    expect(output).toContain(relative(projectDir, root));
    expect(output).toContain(relative(projectDir, child));
    expect(output).not.toContain(projectDir);
  });

  it("honours primaryOnly and leaves subagent models alone", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\nmodel: old/model\n");
    const child = writeRoleFile("subagents/a/role.yaml", "name: Child\nmodel: child/model\n");
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runNonInteractive(roleDir, "provider/new", true, projectDir);
    expect(modelOf(root)).toBe("provider/new");
    expect(modelOf(child)).toBe("child/model");
  });

  it("rejects an invalid model before touching any file", async () => {
    const root = writeRoleFile("role.yaml", "name: Root\nmodel: old/model\n");
    const child = writeRoleFile("subagents/a/role.yaml", "name: Child\nmodel: old/model\n");
    const before = [root, child].map((path) => readFileSync(path, "utf-8"));
    await expect(runNonInteractive(roleDir, "bad\nmodel", false, projectDir)).rejects.toThrow(
      /Invalid model identifier/,
    );
    expect([root, child].map((path) => readFileSync(path, "utf-8"))).toEqual(before);
  });

  it("escapes role names in the summary output", async () => {
    const root = writeRoleFile("role.yaml", 'name: "Bad\\x1BName"\nmodel: old/model\n');
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    try {
      await runNonInteractive(roleDir, "provider/new", false, projectDir);
    } finally {
      spy.mockRestore();
    }
    const output = logs.join("\n");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("Bad\\x1BName");
    expect(modelOf(root)).toBe("provider/new");
  });
});

describe("config TTY gate through the real CLI process", () => {
  function setupSyncedRole(): {
    root: string;
    env: NodeJS.ProcessEnv;
    roleFile: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "rolebox-config-cli-"));
    const env = isolatedCliEnv(root);
    const roleFile = join(env.XDG_CONFIG_HOME!, "opencode", "rolebox", "my-role", "role.yaml");
    mkdirSync(dirname(roleFile), { recursive: true });
    writeFileSync(roleFile, "name: My Role\nmodel: old/model\n", "utf-8");
    return { root, env, roleFile };
  }

  it("non-TTY without a role, target or model exits 1 naming --target and --model", () => {
    const { root, env } = setupSyncedRole();
    try {
      const result = runRoleboxCli(["config"], { cwd: root, env });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: Interactive role selection for `rolebox config` requires a TTY. Pass --target explicitly, or use --model for non-interactive mode.",
      );
      expect(result.stderr).not.toContain("[cause]");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("non-TTY --model without a role exits 1 naming the explicit-role form", () => {
    const { root, env } = setupSyncedRole();
    try {
      const result = runRoleboxCli(["config", "--model", "provider/model"], {
        cwd: root,
        env,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: Interactive role selection for `rolebox config` requires a TTY. Pass the role explicitly, e.g. `rolebox config <role> --model provider/model`.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("non-TTY role with explicit target but no --model requires an interactive terminal", () => {
    const { root, env, roleFile } = setupSyncedRole();
    try {
      const result = runRoleboxCli(["config", "my-role", "--target", "opencode"], {
        cwd: root,
        env,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        "Error: Interactive prompts require a TTY. Use --model for non-interactive mode.",
      );
      expect(readFileSync(roleFile, "utf-8")).toContain("model: old/model");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("explicit role, target and --model configure without a TTY", () => {
    const { root, env, roleFile } = setupSyncedRole();
    try {
      const result = runRoleboxCli(
        ["config", "my-role", "--target", "opencode", "--model", "provider/model"],
        { cwd: root, env },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('Updated 1 role.yaml file(s) to model "provider/model":');
      expect(result.stderr).toBe("");
      expect(readFileSync(roleFile, "utf-8")).toContain("model: provider/model");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("config local role sources", () => {
  function localCliEnv(root: string): NodeJS.ProcessEnv {
    return isolatedCliEnv(root, {
      PI_CODING_AGENT_DIR: join(root, "pi-agent"),
      DSH_HOME: join(root, "dsh-home"),
      CODEX_HOME: join(root, "codex-home"),
      ANTIGRAVITY_CONFIG_DIR: join(root, "antigravity-config"),
    });
  }

  it("edits a registered local role from its authored sourcePath without a sync link", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-config-local-"));
    try {
      const env = localCliEnv(root);
      const sourceDir = join(root, "authored", "local-role");
      const roleFile = join(sourceDir, "role.yaml");
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(roleFile, "name: Local Role\nmodel: old/model\n", "utf-8");
      const lockPath = join(root, "config", "rolebox.lock");
      writeFileSync(
        lockPath,
        dumpYaml({
          version: 1,
          roles: [{
            role: "local-role",
            source: "local",
            sourcePath: sourceDir,
            installedAt: "2025-01-01T00:00:00Z",
          }],
        }),
        "utf-8",
      );
      const lockBefore = readFileSync(lockPath, "utf-8");

      const result = runRoleboxCli(
        ["config", "local-role", "--model", "provider/local"],
        { cwd: root, env },
      );

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('Updated 1 role.yaml file(s) to model "provider/local":');
      expect(result.stderr).toBe("");
      expect(modelOf(roleFile)).toBe("provider/local");
      expect(readFileSync(lockPath, "utf-8")).toBe(lockBefore);
      expect(existsSync(join(env.XDG_CONFIG_HOME!, "opencode", "rolebox", "local-role"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("edits a workspace-active unmanaged role from <workspace>/rolebox without registering it", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-config-workspace-local-"));
    try {
      const env = localCliEnv(root);
      const workspace = join(root, "workspace");
      const roleFile = join(workspace, "rolebox", "workspace-role", "role.yaml");
      mkdirSync(dirname(roleFile), { recursive: true });
      writeFileSync(roleFile, "name: Workspace Role\nmodel: old/model\n", "utf-8");

      const result = runRoleboxCli(
        ["config", "workspace-role", "--model", "provider/workspace"],
        { cwd: workspace, env },
      );

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('Updated 1 role.yaml file(s) to model "provider/workspace":');
      expect(result.stderr).toBe("");
      expect(modelOf(roleFile)).toBe("provider/workspace");
      expect(existsSync(join(root, "config", "rolebox.lock"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("edits a target-located unmanaged role through its target path without registering it", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-config-target-local-"));
    try {
      const env = localCliEnv(root);
      const roleDir = join(env.XDG_CONFIG_HOME!, "opencode", "rolebox", "target-local");
      const roleFile = join(roleDir, "role.yaml");
      mkdirSync(roleDir, { recursive: true });
      writeFileSync(roleFile, "name: Target Local\nmodel: old/model\n", "utf-8");
      writeFileSync(join(roleDir, "NOTES.md"), "keep\n", "utf-8");

      const result = runRoleboxCli(
        ["config", "target-local", "--model", "provider/target"],
        { cwd: root, env },
      );

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('Updated 1 role.yaml file(s) to model "provider/target":');
      expect(result.stderr).toBe("");
      expect(modelOf(roleFile)).toBe("provider/target");
      expect(readFileSync(join(roleDir, "NOTES.md"), "utf-8")).toBe("keep\n");
      expect(existsSync(join(root, "config", "rolebox.lock"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
