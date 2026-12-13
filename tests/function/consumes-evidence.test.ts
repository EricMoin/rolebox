import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildActiveArtifactBlock } from "../../src/prompt/builder.ts";
import { ArtifactStore } from "../../src/function/artifact-store.ts";
import { functionSessionState } from "../../src/function/session-state.ts";
import { functionRuntime } from "../../src/function/runtime-state.ts";
import { handleSystemTransform } from "../../src/hooks/system-transform.ts";
import { HookState } from "../../src/hooks/state.ts";
import { CustomHookRegistry } from "../../src/hooks/custom/registry.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { ResolvedFunction } from "../../src/types.ts";

const SID = "consume-session";
const dirs: string[] = [];

afterEach(() => {
  functionSessionState.clear(SID);
  functionRuntime.clearSession(SID);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "consume-test-"));
  dirs.push(dir);
  return dir;
}

const executeFn: ResolvedFunction = {
  name: "execute",
  description: "Execute mode",
  content: "Execution instructions",
  filePath: "/fake/execute.md",
  source: "built-in",
  consumes: "plan",
};

function makeDeps(dir: string): HookDeps {
  return {
    session: { messages: vi.fn(async () => []) } as unknown as HookDeps["session"],
    roleFunctionsMap: new Map([["dev", [executeFn]]]),
    roleMap: new Map(),
    dir,
    dispatchManager: {} as HookDeps["dispatchManager"],
    loopManager: {} as HookDeps["loopManager"],
    customHooks: new CustomHookRegistry(),
  };
}

async function runTransform(dir: string): Promise<string> {
  functionSessionState.activate(SID, ["execute"]);
  functionRuntime.init(SID, "execute", 1);
  const output = { system: ["host prompt"] };
  await handleSystemTransform({ sessionID: SID, agent: "dev" }, output, new HookState(), makeDeps(dir));
  return output.system.join("\n");
}

describe("consumes artifact injection", () => {
  it("buildActiveArtifactBlock renders the artifact heading over a fenced body", () => {
    const block = buildActiveArtifactBlock("plan", "# My Plan\n\n- Step 1\n- Step 2");
    expect(block).toContain("## Active artifact: plan");
    expect(block).toContain("~~~\n# My Plan\n\n- Step 1\n- Step 2\n~~~");
  });

  it("injects the consumed artifact through the real system.transform path", async () => {
    const dir = tempDir();
    new ArtifactStore(dir).write(SID, "plan", "the plan content");

    const system = await runTransform(dir);

    expect(system).toContain("## Active functions");
    expect(system).toContain("### execute");
    expect(system).toContain("## Active artifact: plan");
    expect(system).toContain("the plan content");
  });

  it("does not inject an artifact block when the consumed artifact is missing", async () => {
    const dir = tempDir();

    const system = await runTransform(dir);

    expect(system).toContain("## Active functions");
    expect(system).toContain("Execution instructions");
    expect(system).not.toContain("## Active artifact:");
  });
});
