import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

interface SelectPromptOptions {
  message: string;
  options: SelectOption[];
  initialValue?: unknown;
}

interface TextPromptOptions {
  message: string;
  defaultValue?: unknown;
  validate?: (value?: string) => string | undefined;
}

interface PromptHandlers {
  select?: (options: SelectPromptOptions) => string | symbol;
  text?: (options: TextPromptOptions) => string | symbol;
  confirm?: (options: unknown) => boolean | symbol;
}

function mockClack(handlers: PromptHandlers): {
  selectCalls: SelectPromptOptions[];
  textCalls: TextPromptOptions[];
} {
  const selectCalls: SelectPromptOptions[] = [];
  const textCalls: TextPromptOptions[] = [];
  vi.doMock("@clack/prompts", () => ({
    intro: () => {},
    outro: () => {},
    note: () => {},
    cancel: () => {},
    isCancel: (value: unknown) => typeof value === "symbol",
    select: async (options: SelectPromptOptions) => {
      selectCalls.push(options);
      return handlers.select ? handlers.select(options) : "acme/alpha";
    },
    text: async (options: TextPromptOptions) => {
      textCalls.push(options);
      if (handlers.text) return handlers.text(options);
      if (options.message.startsWith("Role name")) return "Catalog Role";
      if (options.message.startsWith("Short description")) return "A catalog role";
      if (options.message.startsWith("Number of subagents")) return "1";
      if (options.message.startsWith("Subagent")) return "Researcher";
      return "";
    },
    confirm: async (options: unknown) =>
      handlers.confirm ? handlers.confirm(options) : true,
    spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
    log: {
      error: () => {},
      info: () => {},
      success: () => {},
      message: () => {},
      step: () => {},
      warn: () => {},
      debug: () => {},
    },
  }));
  return { selectCalls, textCalls };
}

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "OPENCODE_CONFIG_DIR",
  "DSH_HOME",
  "PI_CODING_AGENT_DIR",
] as const;

let root: string;
let projectDir: string;
let savedCwd: string;
let savedEnv: Record<string, string | undefined>;
let savedStdinIsTTY: PropertyDescriptor | undefined;

function writeOpencodeCatalog(): void {
  const configDir = join(process.env.XDG_CONFIG_HOME!, "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "opencode.jsonc"),
    JSON.stringify({
      provider: {
        acme: {
          models: {
            beta: { name: "Beta Model" },
            alpha: { name: "Alpha Model" },
          },
        },
      },
    }),
    "utf-8",
  );
}

beforeEach(() => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), "rolebox-init-prompts-"));
  projectDir = join(root, "project");
  mkdirSync(join(projectDir, ".git"), { recursive: true });
  savedCwd = process.cwd();
  process.chdir(projectDir);

  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  process.env.OPENCODE_CONFIG_DIR = join(root, "opencode-config");
  process.env.DSH_HOME = join(root, "dsh");
  process.env.PI_CODING_AGENT_DIR = join(root, "pi");
  writeOpencodeCatalog();

  savedStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
});

afterEach(() => {
  vi.doUnmock("@clack/prompts");
  vi.resetModules();
  process.chdir(savedCwd);
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedStdinIsTTY) {
    Object.defineProperty(process.stdin, "isTTY", savedStdinIsTTY);
  } else {
    delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("init interactive model prompt", () => {
  it("offers models from the opencode catalog and returns the selected model", async () => {
    const { selectCalls } = mockClack({
      select: (options) => {
        if (options.message === "Select default model:") return "acme/beta";
        throw new Error(`unexpected select prompt: ${options.message}`);
      },
    });
    const { runInteractiveWizard } = await import(
      "../../../../src/cli/commands/init/init-prompts.ts"
    );

    const result = await runInteractiveWizard({}, { template: "minimal" });

    expect(result).toMatchObject({
      template: "minimal",
      name: "Catalog Role",
      roleId: "catalog-role",
      description: "A catalog role",
      model: "acme/beta",
    });
    const modelSelect = selectCalls.find(
      (call) => call.message === "Select default model:",
    );
    expect(modelSelect).toBeDefined();
    expect(modelSelect!.initialValue).toBe("acme/alpha");
    expect(modelSelect!.options.map((option) => option.value)).toEqual([
      "acme/alpha",
      "acme/beta",
      "__custom__",
    ]);
    expect(modelSelect!.options.map((option) => option.label)).toEqual([
      "Alpha Model (acme)",
      "Beta Model (acme)",
      "Custom...",
    ]);
    expect(modelSelect!.options[2]!.hint).toBe("Enter any model name");
  });

  it("prepends a prefilled default model that is missing from the catalog", async () => {
    let modelSelect: SelectPromptOptions | undefined;
    mockClack({
      select: (options) => {
        if (options.message === "Select default model:") {
          modelSelect = options;
          return options.initialValue as string;
        }
        throw new Error(`unexpected select prompt: ${options.message}`);
      },
      text: (options) => {
        if (options.message.startsWith("Role name")) return "Prefilled Role";
        if (options.message.startsWith("Short description")) return "Prefilled model";
        return "";
      },
    });
    const { runInteractiveWizard } = await import(
      "../../../../src/cli/commands/init/init-prompts.ts"
    );

    const result = await runInteractiveWizard(
      { name: "Prefilled Role", model: "custom-provider/model-x" },
      { template: "minimal" },
    );

    expect(modelSelect).toBeDefined();
    expect(modelSelect!.initialValue).toBe("custom-provider/model-x");
    expect(modelSelect!.options.map((option) => option.value)).toEqual([
      "custom-provider/model-x",
      "acme/alpha",
      "acme/beta",
      "__custom__",
    ]);
    expect(modelSelect!.options[0]).toEqual({
      value: "custom-provider/model-x",
      label: "custom-provider/model-x",
    });
    expect(result?.model).toBe("custom-provider/model-x");
  });

  it("trims a valid custom model and validates custom input", async () => {
    let customPrompt: TextPromptOptions | undefined;
    mockClack({
      select: (options) => {
        if (options.message === "Select default model:") return "__custom__";
        throw new Error(`unexpected select prompt: ${options.message}`);
      },
      text: (options) => {
        if (options.message === "Enter custom model name:") {
          customPrompt = options;
          return "  acme/gamma  ";
        }
        if (options.message.startsWith("Role name")) return "Custom Model Role";
        if (options.message.startsWith("Short description")) return "Custom model";
        return "";
      },
    });
    const { runInteractiveWizard } = await import(
      "../../../../src/cli/commands/init/init-prompts.ts"
    );

    const result = await runInteractiveWizard({}, { template: "minimal" });

    expect(result?.model).toBe("acme/gamma");
    expect(customPrompt).toBeDefined();
    expect(customPrompt!.validate?.("")).toMatch(/empty/);
    expect(customPrompt!.validate?.("bad\u001b[31m")).toMatch(/control characters/);
  });

  it("rejects an invalid custom model with a display-safe error and no scaffold", async () => {
    mockClack({
      select: (options) => {
        if (options.message === "Select default model:") return "__custom__";
        throw new Error(`unexpected select prompt: ${options.message}`);
      },
      text: (options) => {
        if (options.message === "Enter custom model name:") {
          return "bad\u001b[31m\nmodel";
        }
        if (options.message.startsWith("Role name")) return "Invalid Model Role";
        if (options.message.startsWith("Short description")) return "Invalid model";
        return "";
      },
    });
    const { init } = await import("../../../../src/cli/commands/init.ts");

    let caught: unknown;
    try {
      await init("invalid-model-role", false, "minimal");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("Invalid model identifier");
    expect(message).toContain("bad\\x1B[31m\\x0Amodel");
    expect(message).not.toContain("\u001b");
    expect(message).not.toContain("\nmodel");
    expect(existsSync(join(projectDir, "invalid-model-role"))).toBe(false);
  });

  it("escapes hostile model display names from the catalog", async () => {
    const configDir = join(process.env.XDG_CONFIG_HOME!, "opencode");
    writeFileSync(
      join(configDir, "opencode.jsonc"),
      JSON.stringify({
        provider: {
          acme: {
            models: {
              alpha: { name: "Evil\u001b[31m\nModel" },
            },
          },
        },
      }),
      "utf-8",
    );
    let modelSelect: SelectPromptOptions | undefined;
    mockClack({
      select: (options) => {
        if (options.message === "Select default model:") {
          modelSelect = options;
          return "acme/alpha";
        }
        throw new Error(`unexpected select prompt: ${options.message}`);
      },
    });
    const { runInteractiveWizard } = await import(
      "../../../../src/cli/commands/init/init-prompts.ts"
    );

    await runInteractiveWizard({}, { template: "minimal" });

    expect(modelSelect).toBeDefined();
    const label = modelSelect!.options[0]!.label;
    expect(label).toContain("Evil\\x1B[31m\\x0AModel (acme)");
    expect(label).not.toContain("\u001b");
    expect(label).not.toContain("\n");
  });
});
