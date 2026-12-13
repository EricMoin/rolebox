import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import {
  OpencodeAgentRegistrar,
  OpencodeAgentRegistrarError,
} from "../../../../src/platform/adapters/opencode/agent-registrar.ts";
import { ROLEBOX_AGENT_MARKER, RoleMode } from "../../../../src/constants.ts";
import type { AgentDefinition } from "../../../../src/platform/types.ts";

function agentDef(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "primary",
    name: "Primary",
    description: "A role",
    systemPrompt: "Prompt body",
    mode: RoleMode.Primary,
    ...overrides,
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<OpencodeAgentRegistrarError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OpencodeAgentRegistrarError);
  return caught as OpencodeAgentRegistrarError;
}

const canUsePermissionBits =
  process.platform !== "win32" &&
  (typeof process.getuid !== "function" || process.getuid() !== 0);

describe("OpencodeAgentRegistrar frontmatter serialization (AO-P2-14)", () => {
  let dir: string;
  let registrar: OpencodeAgentRegistrar;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rolebox-opencode-registrar-"));
    registrar = new OpencodeAgentRegistrar(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts the file with YAML frontmatter and escapes values that could inject fields", async () => {
    const def = agentDef({
      id: "ops",
      name: "Ops: Lead",
      description: "Line one\n---\nname: injected\ndescription: shadowed\n# comment",
      systemPrompt: "Prompt body\n---\nStill prompt body",
      mode: RoleMode.Subagent,
      model: "provider/model:special",
    });

    await registrar.register([def]);
    const text = readFileSync(join(dir, "ops.md"), "utf-8");

    expect(text.startsWith("---\n")).toBe(true);
    const closing = text.indexOf("\n---\n", 4);
    expect(closing).toBeGreaterThan(4);
    const yamlText = text.slice(4, closing);
    expect(yamlText).not.toContain(ROLEBOX_AGENT_MARKER);
    expect(parseYaml(yamlText)).toEqual({
      name: def.name,
      description: def.description,
      mode: def.mode,
      model: def.model,
    });

    const body = text.slice(closing + "\n---\n".length);
    expect(body).toContain(ROLEBOX_AGENT_MARKER);
    expect(body).toContain(def.systemPrompt);
  });
});

describe("OpencodeAgentRegistrar failure reporting (AO-P2-15)", () => {
  let dir: string;
  let registrar: OpencodeAgentRegistrar;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rolebox-opencode-registrar-"));
    registrar = new OpencodeAgentRegistrar(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects register() with the failed write instead of reporting success", async () => {
    mkdirSync(join(dir, "broken.md"));
    const err = await rejectionOf(
      registrar.register([agentDef({ id: "good" }), agentDef({ id: "broken" })]),
    );
    expect(err.failures).toEqual([
      expect.objectContaining({ operation: "write", agentId: "broken" }),
    ]);
    // The other agent was still written, and the failure is reported.
    expect(existsSync(join(dir, "good.md"))).toBe(true);
  });

  it("rejects unregister() when a managed file cannot be read or removed", async () => {
    mkdirSync(join(dir, "broken.md"));
    const err = await rejectionOf(registrar.unregister(["broken"]));
    expect(err.failures.some((failure) => failure.operation === "read" && failure.agentId === "broken")).toBe(true);
  });

  it("sync() reports only successful IDs and carries the failures", async () => {
    mkdirSync(join(dir, "broken.md"));

    const err = await rejectionOf(
      registrar.sync([agentDef({ id: "good" }), agentDef({ id: "broken" })]),
    );

    expect(err.result?.added).toEqual(["good"]);
    expect(err.result?.added).not.toContain("broken");
    expect(err.failures.some((failure) => failure.agentId === "broken")).toBe(true);
    expect(existsSync(join(dir, "good.md"))).toBe(true);
  });

  it.skipIf(!canUsePermissionBits)("rejects sync() when writing an updated agent file fails", async () => {
    await registrar.register([agentDef({ id: "agent", description: "old" })]);
    const filePath = join(dir, "agent.md");
    chmodSync(filePath, 0o444);
    try {
      const err = await rejectionOf(
        registrar.sync([agentDef({ id: "agent", description: "new" })]),
      );
      expect(err.result).toEqual({ added: [], removed: [], unchanged: [] });
      expect(err.failures).toEqual([
        expect.objectContaining({ operation: "write", agentId: "agent" }),
      ]);
    } finally {
      chmodSync(filePath, 0o644);
    }
    expect(readFileSync(filePath, "utf-8")).toContain("description: old");
  });

  it.skipIf(!canUsePermissionBits)("rejects sync() when removing a stale managed file fails", async () => {
    await registrar.register([agentDef({ id: "stale" })]);
    chmodSync(dir, 0o555);
    try {
      const err = await rejectionOf(registrar.sync([]));
      expect(err.result).toEqual({ added: [], removed: [], unchanged: [] });
      expect(err.failures).toEqual([
        expect.objectContaining({ operation: "remove", agentId: "stale" }),
      ]);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(existsSync(join(dir, "stale.md"))).toBe(true);
  });

  it.skipIf(!canUsePermissionBits)("rejects unregister() when unlinking a managed file fails", async () => {
    await registrar.register([agentDef({ id: "stale" })]);
    chmodSync(dir, 0o555);
    try {
      const err = await rejectionOf(registrar.unregister(["stale"]));
      expect(err.failures).toEqual([
        expect.objectContaining({ operation: "remove", agentId: "stale" }),
      ]);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(existsSync(join(dir, "stale.md"))).toBe(true);
  });
});
