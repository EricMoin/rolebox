import { describe, expect, it } from "vitest";
import type { ResolvedRole } from "../../../../src/types.ts";
import {
  antigravityConfigToolAllowed,
  antigravityRoleToolAllowed,
  isAntigravityNativeToolName,
} from "../../../../src/platform/adapters/antigravity/tool-policy.ts";

function makeRole(id: string, config: Partial<ResolvedRole["config"]> = {}): ResolvedRole {
  return {
    id,
    config: {
      name: id,
      description: `${id} role`,
      prompt: `${id} prompt`,
      ...config,
    },
    prompt: `${id} prompt`,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

describe("Antigravity tool-policy special prototype names", () => {
  it("does not classify Object.prototype property names as native tools", () => {
    for (const name of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(isAntigravityNativeToolName(name), name).toBe(false);
    }
    expect(isAntigravityNativeToolName("read_file")).toBe(true);
  });

  it("evaluates special tool names without inherited-property confusion or exceptions", () => {
    const restrictive = makeRole("restrictive", {
      permission: { deny: ["toString", "__proto__"] },
      tools: { constructor: false, hasOwnProperty: false },
    }).config;
    expect(antigravityConfigToolAllowed(restrictive, "toString")).toBe(false);
    expect(antigravityConfigToolAllowed(restrictive, "__proto__")).toBe(false);
    expect(antigravityConfigToolAllowed(restrictive, "constructor")).toBe(false);
    expect(antigravityConfigToolAllowed(restrictive, "hasOwnProperty")).toBe(false);
    expect(antigravityConfigToolAllowed(restrictive, "valueOf")).toBe(true);

    const denyAll = makeRole("deny-all", {
      permission: { deny: ["*"] },
    }).config;
    for (const name of ["toString", "constructor", "__proto__", "valueOf"]) {
      expect(antigravityConfigToolAllowed(denyAll, name), name).toBe(false);
    }

    const toolsDenyWildcard = makeRole("tools-deny", {
      tools: { "*": false },
    }).config;
    expect(antigravityConfigToolAllowed(toolsDenyWildcard, "constructor")).toBe(false);
  });

  it("applies role tool policy to special names and still fails closed for unknown roles", () => {
    const role = makeRole("special", { tools: { toString: false } });
    expect(antigravityRoleToolAllowed([role], "special", "toString")).toBe(false);
    expect(antigravityRoleToolAllowed([role], "missing", "read_file")).toBe(false);
  });
});
