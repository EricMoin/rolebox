import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as entry from "../../../src/entries/dsh.ts";
import {
  buildAgentPromptInjector,
  probeAgentPresets,
  probeAgentRegistry,
  probeWorkspaceRegistry,
} from "../../../src/platform/adapters/dsh/entry/context-probes.ts";
import { probeAttachments, probeSystemPrompt, probeWebServer } from "../../../src/platform/adapters/dsh/entry/service-probes.ts";
import { resolveToolForRegistration } from "../../../src/platform/adapters/dsh/entry/tool-registration.ts";
import { openDshGraphRuntime } from "../../../src/platform/adapters/dsh/execution/graph-runtime.ts";

describe("dsh entry progressive split", () => {
  it("keeps the public entry exports while moving helpers to adapter modules", () => {
    expect(entry.name).toBe("rolebox");
    expect(entry.inject).toContain("tools");
    expect(typeof entry.apply).toBe("function");
    expect(entry.buildAgentPromptInjector).toBe(buildAgentPromptInjector);
    expect(entry.probeAttachments).toBe(probeAttachments);
    expect(typeof openDshGraphRuntime).toBe("function");
    expect(typeof resolveToolForRegistration).toBe("function");
    expect(typeof probeAgentRegistry).toBe("function");
    expect(typeof probeAgentPresets).toBe("function");
    expect(typeof probeWorkspaceRegistry).toBe("function");
    expect(typeof probeSystemPrompt).toBe("function");
    expect(typeof probeWebServer).toBe("function");
  });

  it("does not keep the graph runtime or inline type imports inside the entry", () => {
    const entryPath = join(import.meta.dirname, "../../../src/entries/dsh.ts");
    const entrySource = readFileSync(entryPath, "utf-8");
    const runtimePath = join(import.meta.dirname, "../../../src/platform/adapters/dsh/execution/graph-runtime.ts");
    const runtimeSource = readFileSync(runtimePath, "utf-8");
    expect(entrySource).not.toContain("function openGraphRuntime");
    expect(entrySource).not.toMatch(/import\("\.\.\/platform/);
    expect(entrySource.split("\n").length).toBeLessThan(2700);
    expect(runtimeSource).toContain("export interface DshGraphRuntimeDeps");
    expect(runtimeSource).toContain("export function openDshGraphRuntime");
    expect(runtimeSource).not.toContain("../entries/");
  });

  it("keeps optional service probes in adapter modules rather than apply()", () => {
    const entrySource = readFileSync(
      join(import.meta.dirname, "../../../src/entries/dsh.ts"),
      "utf-8",
    );
    expect(entrySource).toContain('from "../platform/adapters/dsh/entry/service-probes.ts"');
    expect(entrySource).toContain('from "../platform/adapters/dsh/entry/context-probes.ts"');
    expect(entrySource).not.toContain("function probeAttachments(");
    expect(entrySource).not.toContain("function probeSystemPrompt(");
    expect(entrySource).not.toContain("function buildAgentPromptInjector(");
  });
});
