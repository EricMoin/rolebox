import { describe, expect, it, vi } from "vitest";
import { createLspRestartServerTool, createLspServersTool } from "../../../src/lsp/tools/server-mgmt.ts";
import type { LspClientManager } from "../../../src/lsp/client-manager.ts";
import type { LspServerState } from "../../../src/lsp/types.ts";
import { toolContext } from "../fixtures/tool-behavior-fixture.ts";

function server(languageId: string, status: LspServerState["status"], pid: number) {
  return {
    languageId,
    pid,
    status,
    capabilities: null,
    startedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("LSP server management tools", () => {
  it("lists dead/failed servers only once and keeps the Running table active-only", async () => {
    const running = [
      server("typescript", "running", 100),
      server("python", "dead", 101),
    ];
    const client = {
      getRunningServers: vi.fn(() => running),
      detectedLanguages: ["go", "typescript"],
    } as unknown as LspClientManager;
    const result = await createLspServersTool(client).execute({} as never, toolContext) as string;
    expect(result).toContain("### Running");
    expect(result).toContain("| typescript | 100 | running |");
    expect(result).toContain("Stopped / Failed");
    expect(result).toContain("python (PID 101): dead");
    expect(result).not.toContain("| python | 101 | dead |");
    expect(result.match(/python/g)).toHaveLength(1);
    expect(result).toContain("- go");
  });

  it("restarts a tracked server outside the auto-detected language list", async () => {
    const running: ReturnType<typeof server>[] = [server("typescript", "dead", 100)];
    const restartServer = vi.fn(async () => {
      running.splice(0, running.length, server("typescript", "running", 200));
    });
    const client = {
      getRunningServers: vi.fn(() => running),
      detectedLanguages: [],
      servers: new Map([["typescript", { languageId: "typescript" }]]),
      restartServer,
    } as unknown as LspClientManager;
    const result = await createLspRestartServerTool(client).execute(
      { languageId: "typescript" },
      toolContext,
    ) as string;
    expect(restartServer).toHaveBeenCalledWith("typescript");
    expect(result).toContain("## Server Restarted: typescript");
    expect(result).toContain("PID: 200");
  });

  it("rejects restart for an unknown language", async () => {
    const restartServer = vi.fn(async () => {});
    const client = {
      getRunningServers: vi.fn(() => []),
      detectedLanguages: [],
      servers: new Map(),
      restartServer,
    } as unknown as LspClientManager;
    const result = await createLspRestartServerTool(client).execute(
      { languageId: "unknown-lang" },
      toolContext,
    ) as string;
    expect(result).toContain("not configured or detected");
    expect(restartServer).not.toHaveBeenCalled();
  });
});
