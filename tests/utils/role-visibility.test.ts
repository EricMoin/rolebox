import { describe, expect, it } from "vitest";
import { findRoleAgent, visibleRolesForAgent } from "../../src/utils/role-visibility.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../src/types.ts";

function subagent(id: string): ResolvedSubAgent {
  return {
    id,
    config: { name: id } as ResolvedSubAgent["config"],
    prompt: "",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    parentId: "director",
    inheritedFrom: {},
  };
}

function role(id: string, subagents: ResolvedSubAgent[] = []): ResolvedRole {
  return { id, config: { name: id } as ResolvedRole["config"], prompt: "", skills: [], functions: [], references: [], subagents };
}

describe("role visibility", () => {
  const roles = [role("director", [subagent("coder")]), role("reviewer")];

  it("finds top-level and nested agents by id", () => {
    expect(findRoleAgent(roles, "reviewer")?.id).toBe("reviewer");
    expect(findRoleAgent(roles, "coder")?.id).toBe("coder");
    expect(findRoleAgent(roles, "missing")).toBeUndefined();
  });

  it("limits explicit actors to their own tree and unattributed callers to public top-level roles", () => {
    expect(visibleRolesForAgent(roles, "director").map(item => item.id)).toEqual(["director"]);
    expect(visibleRolesForAgent(roles, "reviewer").map(item => item.id)).toEqual(["reviewer"]);
    expect(visibleRolesForAgent(roles, "missing")).toEqual([]);
    const publicRoles = visibleRolesForAgent(roles, undefined);
    expect(publicRoles.map(item => item.id)).toEqual(["director", "reviewer"]);
    expect(publicRoles[0]?.subagents).toEqual([]);
    expect(visibleRolesForAgent(roles, "").map(item => item.id)).toEqual(["director", "reviewer"]);
  });
});
