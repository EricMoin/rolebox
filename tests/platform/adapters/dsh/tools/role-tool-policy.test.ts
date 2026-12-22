import { describe, expect, it, vi } from "vitest";
import {
  dshRoleToolRule, installDshRoleToolGuard, type DshToolGuardExecution,
} from "../../../../../src/platform/adapters/dsh/tools/role-tool-policy.ts";

describe("DSH role tool rules", () => {
  it("looks up the native name, a known config alias, then the longest matching wildcard", () => {
    expect(dshRoleToolRule({ Bash: false }, "bash")).toBe(false);
    expect(dshRoleToolRule({ Bash: true, bash: false }, "bash")).toBe(false);
    expect(dshRoleToolRule({ Write: false, write: true }, "write")).toBe(true);
    expect(dshRoleToolRule({ "*": false, WebFetch: true }, "web_fetch")).toBe(true);
    expect(dshRoleToolRule({ "*": false, "custom_*": true }, "custom_probe")).toBe(true);
    expect(dshRoleToolRule({ CustomProbe: true }, "customprobe")).toBeUndefined();
    expect(dshRoleToolRule({}, "constructor")).toBeUndefined();
  });

  it("denies top-level role calls using the current role and registered collision names", () => {
    const dispose = vi.fn();
    let evaluate!: (execution: DshToolGuardExecution) => string | undefined;
    const policy = { Bash: false, format: false, rb_format: true, rb_check: false, check: true, rb_memory_read: false, "*": false };
    const role = { id: "director", config: { tools: policy } };
    const names = new Map([["rb_format", "format"], ["rb_check", "check"], ["rb_memory_read", "memory_read"]]);
    const guard = installDshRoleToolGuard({
      tools: { guard(callback) { evaluate = callback; return dispose; } },
      contextOf: agent => {
        switch (agent.session?.id) {
          case "director": return { role };
          case "attempt": return { role, worker: {} };
          case "child": return { role: { ...role, parentId: "director" } };
          default: return {};
        }
      },
      canonicalToolNameOf: name => names.get(name),
      isDiscoveryTool: (agent, name) => agent.session?.id === "director" && name === "rb_role_tools",
    });
    const call = (name: string, id = "director") => evaluate({ name, agent: { session: { id } } });
    expect(call("bash")).toContain("director");
    policy.Bash = true;
    expect(call("bash")).toBeUndefined();
    expect(call("rb_format")).toContain("rb_format");
    expect(call("rb_check")).toContain("rb_check");
    expect(call("rb_memory_read")).toContain("rb_memory_read");
    expect(call("role_tools")).toContain("role_tools");
    expect(call("rb_role_tools")).toBeUndefined();
    expect(call("rb_format", "child")).toContain("rb_format");
    for (const id of ["attempt", "base"]) expect(call("format", id)).toBeUndefined();
    expect(evaluate({ name: "format" })).toBeUndefined();
    for (const name of ["browse_click", "computer_screenshot", "memory_read"]) expect(call(name)).toBeUndefined();
    guard?.();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("refuses the call (fail closed) when role-policy resolution throws", () => {
    const cases: Array<{ contextOf?: () => never | { role?: undefined }; canonicalToolNameOf?: () => never }> = [
      { contextOf: () => { throw new Error("role lookup failed"); } },
      { contextOf: () => ({ role: undefined }), canonicalToolNameOf: () => { throw new Error("alias lookup failed"); } },
    ];
    for (const override of cases) {
      let evaluate!: (execution: DshToolGuardExecution) => string | undefined;
      const dispose = vi.fn();
      const guard = installDshRoleToolGuard({
        tools: { guard(callback) { evaluate = callback; return dispose; } },
        contextOf: override.contextOf ?? (() => ({ role: undefined })),
        canonicalToolNameOf: override.canonicalToolNameOf,
      });
      try {
        expect(() => evaluate({ name: "bash", agent: { session: { id: "director" } } })).not.toThrow();
        const reason = evaluate({ name: "bash", agent: { session: { id: "director" } } });
        expect(reason).toContain('"bash"');
        expect(reason).toContain("fail closed");
      } finally {
        guard?.();
        expect(dispose).toHaveBeenCalledOnce();
      }
    }
  });
});
