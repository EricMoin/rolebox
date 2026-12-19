import { describe, expect, it } from "vitest";
import { PiAgentRegistrar } from "../../../../../src/platform/adapters/pi/roles/agent-registrar.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "role-a",
    name: "Role A",
    description: "Role A description",
    systemPrompt: "You are Role A.",
    ...overrides,
  };
}

describe("PiAgentRegistrar.sync definition equality and duplicates", () => {
  it("treats reordered keys and omitted optional fields with undefined as unchanged", async () => {
    const registrar = new PiAgentRegistrar();
    await registrar.register([
      {
        id: "role-a",
        name: "Role A",
        description: "Role A description",
        systemPrompt: "You are Role A.",
        tools: { allow: ["read"], deny: ["write"] },
      },
    ]);

    const diff = await registrar.sync([
      {
        tools: { deny: ["write"], allow: ["read"] },
        systemPrompt: "You are Role A.",
        description: "Role A description",
        name: "Role A",
        id: "role-a",
        model: undefined,
      },
    ]);

    expect(diff).toEqual({ added: [], removed: [], unchanged: ["role-a"] });
  });

  it("reports a duplicated new id once and keeps the last definition", async () => {
    const registrar = new PiAgentRegistrar();

    const diff = await registrar.sync([
      definition({ id: "dup", description: "first" }),
      definition({ id: "dup", description: "last" }),
    ]);

    expect(diff.added).toEqual(["dup"]);
    expect(diff.removed).toEqual([]);
    expect(diff.unchanged).toEqual([]);
    expect(registrar.getRegisteredAgents()).toEqual([
      definition({ id: "dup", description: "last" }),
    ]);
  });

  it("register replaces an existing id and sync reports the changed definition as added", async () => {
    const registrar = new PiAgentRegistrar();
    await registrar.register([definition({ description: "old" })]);
    await registrar.register([definition({ description: "new" })]);
    expect(registrar.getRegisteredAgents()[0]?.description).toBe("new");

    const diff = await registrar.sync([definition({ description: "newer" })]);
    expect(diff).toEqual({ added: ["role-a"], removed: [], unchanged: [] });
  });
});

describe("PiAgentRegistrar skill paths", () => {
  it("returns per-agent skill paths while keeping the deduplicated union", () => {
    const registrar = new PiAgentRegistrar();
    registrar.registerSkillPath("role-a", "/skills/a");
    registrar.registerSkillPath("role-a", "/skills/shared");
    registrar.registerSkillPath("role-b", "/skills/b");
    registrar.registerSkillPath("role-a--child", "/skills/child");

    expect(registrar.getSkillPathsForAgent("role-a")).toEqual(["/skills/a", "/skills/shared"]);
    expect(registrar.getSkillPathsForAgent("role-b")).toEqual(["/skills/b"]);
    expect(registrar.getSkillPathsForAgent("role-a--child")).toEqual(["/skills/child"]);
    expect(registrar.getSkillPathsForAgent("unknown")).toEqual([]);
    expect(registrar.getSkillPaths()).toEqual([
      "/skills/a",
      "/skills/shared",
      "/skills/b",
      "/skills/child",
    ]);

    registrar.unregisterSkillPath("role-a");
    expect(registrar.getSkillPathsForAgent("role-a")).toEqual([]);
    expect(registrar.getSkillPaths()).toEqual(["/skills/b", "/skills/child"]);
  });
});
