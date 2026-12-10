/**
 * Structural regression guards for the Pi process-session split: the adapter
 * delegates runner/prompt/event/helper responsibilities, and the extracted pure
 * helpers keep their public behavior.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Message } from "../../../../../src/platform/types.ts";
import {
  buildContinuationPrompt,
  extractLastAssistantText,
  isFinalTurn,
  serializeMessagesForContext,
  unrefHandle,
} from "../../../../../src/platform/adapters/pi/session/process-session-helpers.ts";
import { buildProcessSystemPrompt } from "../../../../../src/prompt/process-system-prompt.ts";

const source = readFileSync(
  "src/platform/adapters/pi/session/process-session.ts",
  "utf8",
);

function message(role: string, parts: Array<Record<string, unknown>>, finish?: string): Message {
  return {
    info: { role, ...(finish === undefined ? {} : { finish }) },
    parts,
  } as unknown as Message;
}

describe("Pi process-session module boundaries", () => {
  it("does not assemble upper-domain prompt blocks inside the adapter", () => {
    expect(source).not.toMatch(/memory\/context|memory\/store|computer\/context|browse\/context|prompt\/graph-worker/);
    expect(source).toContain('from "../../../../prompt/process-system-prompt.ts"');
    expect(source).toContain('from "./process-events.ts"');
    expect(source).toContain('from "./process-runner.ts"');
    expect(source).not.toContain("const processStdout");
    expect(source).not.toContain("switch (event.type)");
  });

  it("imports no memory/computer/browse domain module and delegates the builder input", () => {
    const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    expect(specifiers.length).toBeGreaterThan(10);
    for (const specifier of specifiers) {
      expect(specifier).not.toMatch(/memory\//);
      expect(specifier).not.toMatch(/computer\//);
      expect(specifier).not.toMatch(/browse\//);
      expect(specifier).not.toMatch(/loader\/(computer|browse)-grants/);
      expect(specifier).not.toMatch(/prompt\/graph-worker/);
    }
    expect(source).toContain("graphDispatchAgent: graphDispatch?.request?.agent,");
    expect(source).toContain(
      "workerToolAllowed: workerTools ? (name) => piWorkerToolAllowed(name, workerTools) : undefined,",
    );
    expect(source).not.toContain("buildMemoryContext(");
    expect(source).not.toContain("buildComputerContext(");
    expect(source).not.toContain("buildBrowseContext(");
    expect(existsSync("src/platform/adapters/pi/session/process-system-prompt.ts")).toBe(false);
  });

  it("delegates orphan recovery to the sidecar-recovery module", () => {
    expect(source).toContain('from "./sidecar-recovery.ts"');
    expect(source).toContain("createRecoveredProcessRecord(id)");
    expect(source).toContain("replayRecoveredSessionEvents(record, events, {");
    const recovery = readFileSync(
      "src/platform/adapters/pi/session/sidecar-recovery.ts",
      "utf8",
    );
    expect(recovery).not.toMatch(/from\s+"\.\/process-session\.ts"/);
    expect(recovery).toContain("export function createRecoveredProcessRecord");
    expect(recovery).toContain("export function replayRecoveredSessionEvents");
  });

  it("injects the process runner instead of spawning inside the adapter", () => {
    expect(source).toContain('from "./process-runner.ts"');
    expect(source).toContain("await launchPiProcess({");
    expect(source).toContain("eventBridgeOf:");
    expect(source).toContain("onEvent:");
    expect(source).not.toMatch(/from\s+"node:child_process"/);
    const runner = readFileSync(
      "src/platform/adapters/pi/session/process-runner.ts",
      "utf8",
    );
    expect(runner).toContain("export interface LaunchPiProcessInput");
    expect(runner).toContain("export async function launchPiProcess");
    for (const field of ["eventBridgeOf", "onEvent", "command", "tmpDir", "sysPromptPath"]) {
      expect(runner).toContain(field);
    }
    const runnerSpecifiers = [...runner.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
    for (const specifier of runnerSpecifiers) {
      expect(specifier).not.toMatch(/memory\//);
      expect(specifier).not.toMatch(/computer\//);
      expect(specifier).not.toMatch(/browse\//);
    }
  });

  it("keeps prompt and continuation helpers behavior", () => {
    const messages = [
      message("assistant", [{ type: "text", text: "done" }]),
      message("assistant", [{ type: "reasoning", text: "why" }, { type: "text", text: "final" }], "stop"),
    ];
    expect(extractLastAssistantText(messages)).toBe("final");
    expect(serializeMessagesForContext(messages)).toContain("[reasoning]: why");
    expect(buildContinuationPrompt([], "next")).toBe("next");
    expect(buildContinuationPrompt(messages, "next")).toContain(
      "— Previous messages reproduced above for context —",
    );
    expect(isFinalTurn(messages)).toBe(true);
    expect(isFinalTurn([message("assistant", [{ type: "tool", tool: "bash" }])])).toBe(false);
  });

  it("assembles ordinary versus graph-worker prompts through one helper", () => {
    const log = { debug() {} } as never;
    const config = {
      systemPrompt: "ordinary",
      graphWorkerSystemPrompt: "worker",
    };
    expect(buildProcessSystemPrompt({
      agentConfig: config,
      graphWorkerActive: false,
      log,
    })).toBe("ordinary");
    expect(buildProcessSystemPrompt({
      agentConfig: config,
      graphWorkerActive: true,
      systemPrompt: "explicit",
      log,
    })).toBe("worker");
    expect(buildProcessSystemPrompt({
      agentConfig: { systemPrompt: "base" },
      graphWorkerActive: false,
      systemPrompt: "explicit",
      log,
    })).toBe("explicit");
  });

  it("unrefs only handles that expose unref", () => {
    let calls = 0;
    unrefHandle({ unref: () => { calls += 1; } });
    unrefHandle({});
    unrefHandle(null);
    expect(calls).toBe(1);
  });
});
