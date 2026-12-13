import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  callsMatching,
  forbiddenImports,
  functionDeclarations,
  hasCall,
  hasExport,
  hasImport,
  importReferences,
  readSource,
  variableDeclarations,
} from "../../helpers/ast-inspect.ts";
import * as entry from "../../../src/entries/dsh.ts";
import {
  buildAgentPromptInjector,
  probeAgentPresets,
  probeAgentRegistry,
  probeWorkspaceRegistry,
} from "../../../src/platform/adapters/dsh/entry/context-probes.ts";
import { probeAttachments, probeSystemPrompt, probeWebServer } from "../../../src/platform/adapters/dsh/entry/service-probes.ts";
import {
  createDshToolRegistration,
  isNamespaceEnabled,
  resolveToolForRegistration,
} from "../../../src/platform/adapters/dsh/entry/tool-registration.ts";
import { createDshTeamWiring } from "../../../src/platform/adapters/dsh/entry/team-wiring.ts";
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
    expect(typeof isNamespaceEnabled).toBe("function");
    expect(typeof createDshToolRegistration).toBe("function");
    expect(typeof createDshTeamWiring).toBe("function");
    expect(typeof probeAgentRegistry).toBe("function");
    expect(typeof probeAgentPresets).toBe("function");
    expect(typeof probeWorkspaceRegistry).toBe("function");
    expect(typeof probeSystemPrompt).toBe("function");
    expect(typeof probeWebServer).toBe("function");
  });

  it("does not keep the graph runtime or inline type imports inside the entry", () => {
    const entryPath = join(import.meta.dirname, "../../../src/entries/dsh.ts");
    const entrySource = readSource(entryPath);
    const runtimePath = join(import.meta.dirname, "../../../src/platform/adapters/dsh/execution/graph-runtime.ts");
    const runtimeSource = readSource(runtimePath);
    // Positive control: the entry imports the extracted runtime instead of declaring it.
    expect(hasImport(entrySource, "../platform/adapters/dsh/execution/graph-runtime.ts")).toBe(true);
    expect(functionDeclarations(entrySource, { name: "openGraphRuntime" })).toEqual([]);
    expect(functionDeclarations(entrySource, { name: "openDshGraphRuntime" })).toEqual([]);
    expect(
      importReferences(entrySource).filter(
        (reference) =>
          reference.kind === "dynamic-import" && reference.specifier.startsWith("../platform"),
      ),
    ).toEqual([]);
    expect(entrySource.text.split("\n").length).toBeLessThan(2700);
    expect(hasExport(runtimeSource, "DshGraphRuntimeDeps", { kind: "interface" })).toBe(true);
    expect(
      functionDeclarations(runtimeSource, {
        name: "openDshGraphRuntime",
        exported: true,
        hasBody: true,
      }),
    ).toHaveLength(1);
    expect(hasExport(runtimeSource, "openDshGraphRuntime", { kind: "function" })).toBe(true);
    expect(forbiddenImports(runtimeSource, (specifier) => specifier.includes("../entries/"))).toEqual([]);
  });

  it("keeps optional service probes in adapter modules rather than apply()", () => {
    const entrySource = readSource(
      join(import.meta.dirname, "../../../src/entries/dsh.ts"),
    );
    expect(hasImport(entrySource, "../platform/adapters/dsh/entry/service-probes.ts")).toBe(true);
    expect(hasImport(entrySource, "../platform/adapters/dsh/entry/context-probes.ts")).toBe(true);
    expect(functionDeclarations(entrySource, { name: "probeAttachments" })).toEqual([]);
    expect(functionDeclarations(entrySource, { name: "probeSystemPrompt" })).toEqual([]);
    expect(functionDeclarations(entrySource, { name: "buildAgentPromptInjector" })).toEqual([]);
    // Positive control: the declarations actually live in their extracted modules.
    const serviceProbes = readSource(
      join(import.meta.dirname, "../../../src/platform/adapters/dsh/entry/service-probes.ts"),
    );
    const contextProbes = readSource(
      join(import.meta.dirname, "../../../src/platform/adapters/dsh/entry/context-probes.ts"),
    );
    expect(hasExport(serviceProbes, "probeAttachments", { kind: "function" })).toBe(true);
    expect(hasExport(serviceProbes, "probeSystemPrompt", { kind: "function" })).toBe(true);
    expect(hasExport(contextProbes, "buildAgentPromptInjector", { kind: "function" })).toBe(true);
  });

  it("keeps team wiring and tool registration out of the entry", () => {
    const entryPath = join(import.meta.dirname, "../../../src/entries/dsh.ts");
    const entrySource = readSource(entryPath);
    expect(hasImport(entrySource, "../platform/adapters/dsh/entry/team-wiring.ts")).toBe(true);
    expect(hasImport(entrySource, "../platform/adapters/dsh/entry/tool-registration.ts")).toBe(true);
    for (const name of ["resolveTeamRole", "teamRuntime", "teamCaller", "teamContext"]) {
      expect(functionDeclarations(entrySource, { name }), name).toEqual([]);
    }
    expect(variableDeclarations(entrySource, { name: "roleSnapshotDisposers" })).toEqual([]);
    expect(variableDeclarations(entrySource, { name: "probeToolName" })).toEqual([]);
    expect(callsMatching(entrySource, { callee: "filteredTools.add" })).toEqual([]);
    expect(hasCall(entrySource, "resolveToolForRegistration")).toBe(false);
    expect(entrySource.text.split("\n").length).toBeLessThan(1500);

    // Positive control: the moved behavior is still present in the extracted module.
    const toolRegistration = readSource(
      join(import.meta.dirname, "../../../src/platform/adapters/dsh/entry/tool-registration.ts"),
    );
    expect(callsMatching(toolRegistration, { callee: "filteredTools.add" }).length).toBeGreaterThan(0);
    expect(hasCall(toolRegistration, "resolveToolForRegistration")).toBe(true);
    expect(variableDeclarations(toolRegistration, { name: "roleSnapshotDisposers" })).toHaveLength(1);
    expect(variableDeclarations(toolRegistration, { name: "probeToolName" })).toHaveLength(1);
    const teamWiring = readSource(
      join(import.meta.dirname, "../../../src/platform/adapters/dsh/entry/team-wiring.ts"),
    );
    for (const name of ["resolveTeamRole", "teamRuntime", "teamCaller", "teamContext"]) {
      expect(functionDeclarations(teamWiring, { name }).length, name).toBeGreaterThan(0);
    }
  });

  it("keeps the extracted entry modules free of host SDK imports and entry back-imports", () => {
    const base = join(import.meta.dirname, "../../../src/platform/adapters/dsh/entry");
    const isPlatformSdk = (specifier: string): boolean =>
      specifier.includes("@opencode-ai/") || specifier.includes("@deepseek-ai/");
    const sources = ["team-wiring.ts", "tool-registration.ts", "plugin-config.ts", "plugin-contract.ts", "web-surfaces.ts"]
      .map((file) => ({ file, source: readSource(join(base, file)) }));
    // Positive control: the AST scan observes real imports in the extracted modules.
    expect(hasImport(sources[0]!.source, "./plugin-contract.ts")).toBe(true);
    for (const { file, source } of sources) {
      expect(importReferences(source).length, file).toBeGreaterThan(0);
      expect(forbiddenImports(source, isPlatformSdk), file).toEqual([]);
    }
    for (const { file, source } of sources.filter(
      ({ file }) => file === "team-wiring.ts" || file === "tool-registration.ts",
    )) {
      expect(
        forbiddenImports(source, (specifier) => specifier.includes("../entries/")),
        file,
      ).toEqual([]);
    }
  });
});
