import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bootstrapRoles } from "../../src/resolver/bootstrap.js";
import { bindRoleFunctionsMap, roleFunctionsMap } from "../../src/resolver/registry.js";
import { createSignalTool } from "../../src/signal/signal-tool.js";
import { functionRuntime } from "../../src/function/runtime-state.js";
import { functionSessionState } from "../../src/function/session-state.js";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.js";
import { ArtifactStore } from "../../src/function/artifact-store.js";
import type { CanonicalToolContext } from "../../src/platform/types.js";
import type { ResolvedFunction } from "../../src/types.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  functionRuntime.resetAll();
  sessionSignalLedger.resetAll();
});

function context(sessionID: string, directory: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "msg-registry",
    agent: "alpha",
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

describe("resolver registry binding", () => {
  it("publishes a context-provided roleFunctionsMap so leaf tools see resolved functions", async () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-registry-test-"));
    roots.push(root);
    const roleboxDir = join(root, "rolebox");
    const roleDir = join(roleboxDir, "alpha");
    const functionsDir = join(roleDir, "functions");
    mkdirSync(functionsDir, { recursive: true });
    writeFileSync(
      join(roleDir, "role.yaml"),
      JSON.stringify({ name: "Alpha", prompt: "Alpha prompt", functions: ["capture"] }),
      "utf-8",
    );
    writeFileSync(
      join(functionsDir, "capture.md"),
      [
        "---",
        "name: capture",
        "description: Captures payload",
        "observe:",
        "  - on: tool_after",
        "    tool: signal",
        "    capture_payload_as: signal_payload",
        "---",
        "Capture instructions",
      ].join("\n"),
      "utf-8",
    );

    const previous = roleFunctionsMap;
    const local = new Map<string, ResolvedFunction[]>();
    const sessionID = "registry-session";
    try {
      const result = await bootstrapRoles({
        roleboxDir,
        globalSkillsDir: join(root, "global-skills"),
        configDir: root,
        builtinDir: join(root, "builtin"),
        roleFunctionsMap: local,
      });
      expect(result.resolved).toBe(1);
      expect(local.get("alpha")?.map(fn => fn.name)).toEqual(["capture"]);
      expect(roleFunctionsMap).toBe(local);

      functionSessionState.activate(sessionID, ["capture"]);
      functionRuntime.init(sessionID, "capture", 1);
      const signalTool = createSignalTool(roleFunctionsMap);
      await signalTool.execute(
        { type: "answer", payload: { ok: true } },
        context(sessionID, root),
      );
      const artifacts = new ArtifactStore(root);
      expect(artifacts.exists(sessionID, "signal_payload")).toBe(true);
      expect(artifacts.read(sessionID, "signal_payload")).toContain('"ok":true');
    } finally {
      functionSessionState.clear(sessionID);
      functionRuntime.clearSession(sessionID);
      bindRoleFunctionsMap(previous);
    }
  });
});
