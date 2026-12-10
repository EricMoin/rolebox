/**
 * Pi entry wiring guards after moving the process prompt builder to the core
 * prompt layer: the adapter keeps its constructor/setter contract, the entry
 * still constructs it the same way and injects the worker tool config, and no
 * adapter-local prompt builder is resurrected.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const entry = readFileSync("src/entries/pi.ts", "utf8");

describe("Pi entry session-adapter wiring", () => {
  it("keeps the adapter constructor arguments and graph-worker setters", () => {
    expect(entry).toContain(
      'import { PiProcessSessionAdapter } from "../platform/adapters/pi/session/process-session.ts";',
    );
    expect(entry).toContain("const sessionAdapter = new PiProcessSessionAdapter(undefined, piSessionDir);");
    expect(entry).toContain("sessionAdapter.setEventBridge(eventBridge);");
    expect(entry).toContain("sessionAdapter.recoverOrphanedSessions()");
    expect(entry).toContain("sessionAdapter.setGraphWorkerToolConfig(");
    expect(entry).toContain("piWorkerToolConfig(baseline,");
    expect(entry).toContain("sessionAdapter.setGraphWorkerChannel(");
  });

  it("does not own or import the process system-prompt builder", () => {
    expect(entry).not.toContain("buildProcessSystemPrompt");
    expect(entry).not.toContain("process-system-prompt");
    const specifiers = [...entry.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    for (const specifier of specifiers) {
      expect(specifier).not.toMatch(/process-system-prompt/);
    }
    expect(existsSync("src/platform/adapters/pi/session/process-system-prompt.ts")).toBe(false);
  });
});
