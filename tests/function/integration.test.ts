import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ResolvedFunction } from "../../src/types.js";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveFunctions } from "../../src/function/file-resolver.js";
import { functionSessionState } from "../../src/function/session-state.js";
import { functionRuntime } from "../../src/function/runtime-state.js";
import { handleChatMessage } from "../../src/hooks/chat-message.ts";
import { handleSystemTransform } from "../../src/hooks/system-transform.ts";
import { HookState } from "../../src/hooks/state.ts";
import { CustomHookRegistry } from "../../src/hooks/custom/registry.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";

const SID = "ses-integration";
let tmpRoots: string[] = [];

const planFunction: ResolvedFunction = {
  name: "plan",
  description: "Strategic planning",
  content: "You are in planning mode. Analyze and create structured plans.",
  filePath: "/tmp/fake/plan.md",
  source: "built-in",
};

const executeFunction: ResolvedFunction = {
  name: "execute",
  description: "Execution mode",
  content: "You are in execution mode. Follow the plan step by step.",
  filePath: "/tmp/fake/execute.md",
  source: "built-in",
};

const roleFunctions = [planFunction, executeFunction];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-test-"));
  tmpRoots.push(dir);
  return dir;
}

function makeDeps(
  dir: string,
  roleFunctionsMap: Map<string, ResolvedFunction[]> = new Map([["reviewer", roleFunctions]]),
): HookDeps {
  return {
    session: { messages: vi.fn(async () => []) } as unknown as HookDeps["session"],
    roleFunctionsMap,
    roleMap: new Map(),
    dir,
    dispatchManager: {} as HookDeps["dispatchManager"],
    loopManager: {} as HookDeps["loopManager"],
    customHooks: new CustomHookRegistry(),
  };
}

async function sendMessage(
  text: string,
  state: HookState,
  deps: HookDeps,
  agent = "reviewer",
): Promise<{ type: string; text: string }> {
  const output = { parts: [{ type: "text", text }] };
  await handleChatMessage({ agent, sessionID: SID }, output, state, deps);
  return output.parts[0]!;
}

beforeEach(() => {
  functionSessionState.clear(SID);
  functionRuntime.clearSession(SID);
});

afterEach(() => {
  functionSessionState.clear(SID);
  functionRuntime.clearSession(SID);
  for (const dir of tmpRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tmpRoots = [];
});

describe("Function Integration — Full Pipeline", () => {
  it("parses and activates functions through the real chat.message hook", async () => {
    const dir = tmpDir();
    const state = new HookState();
    const part = await sendMessage("|plan| build a REST API", state, makeDeps(dir));

    expect(part.text).toBe("build a REST API");
    expect(functionSessionState.isActive(SID, "plan")).toBe(true);
    expect(functionRuntime.get(SID, "plan")).toBeDefined();
  });

  it("injects active functions through the real system.transform hook", async () => {
    const dir = tmpDir();
    const state = new HookState();
    const deps = makeDeps(dir);
    await sendMessage("|plan| build a REST API", state, deps);

    const output = { system: ["host prompt"] };
    await handleSystemTransform({ sessionID: SID, agent: "reviewer" }, output, state, deps);
    const joined = output.system.join("\n");

    expect(joined).toContain("host prompt");
    expect(joined).toContain("## Active functions");
    expect(joined).toContain("### plan");
    expect(joined).toContain("You are in planning mode.");
    expect(joined).toContain("~~~");
  });

  it("does not activate functions outside the role's configured list", async () => {
    const dir = tmpDir();
    const state = new HookState();
    const part = await sendMessage("|nonexistent| do something", state, makeDeps(dir));

    expect(part.text).toBe("do something");
    expect(functionSessionState.getActive(SID).size).toBe(0);
  });

  it("handles multiple consecutive function activations", async () => {
    const dir = tmpDir();
    const state = new HookState();
    const deps = makeDeps(dir);
    const part = await sendMessage("|plan||execute| review", state, deps);

    expect(part.text).toBe("review");
    expect(functionSessionState.isActive(SID, "plan")).toBe(true);
    expect(functionSessionState.isActive(SID, "execute")).toBe(true);

    const output = { system: ["host prompt"] };
    await handleSystemTransform({ sessionID: SID, agent: "reviewer" }, output, state, deps);
    const activeBlock = output.system.find((entry) => entry.startsWith("## Active functions"));
    expect(activeBlock).toBeDefined();
    expect(activeBlock).toContain("You are in planning mode.");
    expect(activeBlock).toContain("You are in execution mode.");
  });

  it("uses cleaned text across consecutive chat.message calls", async () => {
    const dir = tmpDir();
    const state = new HookState();
    const deps = makeDeps(dir);

    const first = await sendMessage("|plan| build X", state, deps);
    const second = await sendMessage("|execute| test it", state, deps);

    expect(first.text).toBe("build X");
    expect(second.text).toBe("test it");
    expect(functionSessionState.getActive(SID).size).toBe(2);
    expect(functionSessionState.isActive(SID, "plan")).toBe(true);
    expect(functionSessionState.isActive(SID, "execute")).toBe(true);
  });

  it("injects no active function block when no functions are active", async () => {
    const dir = tmpDir();
    const state = new HookState();
    const output = { system: ["host prompt"] };

    await handleSystemTransform(
      { sessionID: SID, agent: "reviewer" },
      output,
      state,
      makeDeps(dir, new Map([["reviewer", []]])),
    );

    expect(output.system).toEqual(["host prompt"]);
  });

  it("undefined sessionID in system.transform does nothing", async () => {
    const state = new HookState();
    const output = { system: ["host prompt"] };
    const customHooks = new CustomHookRegistry();
    const runHooks = vi.spyOn(customHooks, "runHooks");
    const messages = vi.fn(async () => []);
    const deps = {
      session: { messages },
      roleFunctionsMap: new Map([["reviewer", roleFunctions]]),
      roleMap: new Map(),
      dir: "/tmp/rolebox-test-no-session",
      dispatchManager: {},
      loopManager: {},
      customHooks,
    } as unknown as HookDeps;

    await handleSystemTransform({ sessionID: undefined, agent: "reviewer" }, output, state, deps);

    expect(output.system).toEqual(["host prompt"]);
    expect(runHooks).not.toHaveBeenCalled();
    expect(messages).not.toHaveBeenCalled();
    expect(state.pendingCorrections.size).toBe(0);
    expect(state.sessionAgentRegistry.size).toBe(0);
  });

  it("integrates resolution, chat.message activation, and system.transform injection", async () => {
    const roleDir = tmpDir();
    const globalDir = tmpDir();
    const builtinDir = tmpDir();

    mkdirSync(join(roleDir, "functions"), { recursive: true });
    writeFileSync(
      join(roleDir, "functions", "plan.md"),
      "---\nname: plan\ndescription: Role-specific plan\n---\nRole plan content",
    );

    mkdirSync(join(globalDir, "functions"), { recursive: true });
    writeFileSync(
      join(globalDir, "functions", "execute.md"),
      "---\nname: execute\ndescription: Global execute\n---\nGlobal execute content",
    );

    const resolved = await resolveFunctions(
      ["plan", "execute"],
      roleDir,
      join(globalDir, "functions"),
      builtinDir,
    );

    expect(resolved).toHaveLength(2);
    const planFn = resolved.find((f) => f.name === "plan")!;
    expect(planFn.source).toBe("role-local");
    expect(planFn.content).toContain("Role plan content");
    const execFn = resolved.find((f) => f.name === "execute")!;
    expect(execFn.source).toBe("global");

    const state = new HookState();
    const deps = makeDeps(roleDir, new Map([["reviewer", resolved]]));
    const part = await sendMessage("|plan||execute| review", state, deps);
    expect(part.text).toBe("review");
    expect(functionSessionState.getActive(SID).size).toBe(2);

    const output = { system: ["host prompt"] };
    await handleSystemTransform({ sessionID: SID, agent: "reviewer" }, output, state, deps);
    const activeBlock = output.system.find((entry) => entry.startsWith("## Active functions"));
    expect(activeBlock).toBeDefined();
    expect(activeBlock).toContain("Role plan content");
    expect(activeBlock).toContain("Global execute content");
  });
});
