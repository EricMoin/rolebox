/**
 * Structural regression guards for the Pi process-session split: the adapter
 * delegates runner/prompt/event/helper responsibilities, and the extracted pure
 * helpers keep their public behavior.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { Message } from "../../../../../src/platform/types.ts";
import {
  extractLastAssistantText,
  isFinalTurn,
  unrefHandle,
} from "../../../../../src/platform/adapters/pi/session/process-session-helpers.ts";
import { buildProcessSystemPrompt } from "../../../../../src/prompt/process-system-prompt.ts";
import {
  callsMatching,
  findNodes,
  forbiddenImports,
  functionDeclarations,
  hasCall,
  hasExport,
  hasImportResolvingTo,
  importReferences,
  importSpecifiers,
  interfaceDeclarations,
  methodDeclarations,
  objectLiterals,
  parseSourceText,
  propertyDeclarations,
  readSource,
  variableDeclarations,
  type CallInfo,
  type ParsedSource,
} from "../../../../helpers/ast-inspect.ts";

const SESSION_DIR = resolve(
  import.meta.dirname,
  "../../../../../src/platform/adapters/pi/session",
);
const SESSION_PATH = join(SESSION_DIR, "process-session.ts");
const SPAWN_PATH = join(SESSION_DIR, "process-session-spawn.ts");
const TURN_PATH = join(SESSION_DIR, "process-session-turn.ts");
const REPLAY_PATH = join(SESSION_DIR, "process-session-replay.ts");
const ORPHAN_RECOVERY_PATH = join(SESSION_DIR, "process-session-recovery.ts");
const RECOVERY_PATH = join(SESSION_DIR, "sidecar-recovery.ts");
const RUNNER_PATH = join(SESSION_DIR, "process-runner.ts");
const PROMPT_SYSTEM_PROMPT_PATH = resolve(
  import.meta.dirname,
  "../../../../../src/prompt/process-system-prompt.ts",
);

const sessionSource = readSource(SESSION_PATH);
const spawnSource = readSource(SPAWN_PATH);
const turnSource = readSource(TURN_PATH);
const replaySource = readSource(REPLAY_PATH);
const orphanRecoverySource = readSource(ORPHAN_RECOVERY_PATH);
const recoverySource = readSource(RECOVERY_PATH);
const runnerSource = readSource(RUNNER_PATH);

function message(role: string, parts: Array<Record<string, unknown>>, finish?: string): Message {
  return {
    info: { role, ...(finish === undefined ? {} : { finish }) },
    parts,
  } as unknown as Message;
}

function importsUpperDomainPromptBlock(specifier: string): boolean {
  return [
    "memory/context",
    "memory/store",
    "computer/context",
    "browse/context",
    "prompt/graph-worker",
  ].some((fragment) => specifier.includes(fragment));
}

function importsForbiddenDomain(specifier: string): boolean {
  return importsUpperDomainPromptBlock(specifier) ||
    ["memory/", "computer/", "browse/"].some((segment) => specifier.includes(segment)) ||
    specifier.includes("loader/computer-grants") ||
    specifier.includes("loader/browse-grants");
}

function switchExpressionsOn(source: ParsedSource, expressionText: string): ts.Node[] {
  return findNodes(
    source,
    (node) =>
      ts.isSwitchStatement(node) &&
      node.expression.getText(source.sourceFile) === expressionText,
  );
}

function awaitedLaunchCalls(source: ParsedSource): CallInfo[] {
  return callsMatching(source, {
    calleeName: "launchPiProcess",
    argCount: 1,
    args: [{ kind: "object" }],
  }).filter((call) => call.node.parent?.kind === ts.SyntaxKind.AwaitExpression);
}

function objectLiteralArgumentOf(source: ParsedSource, call: CallInfo) {
  const argument = call.args[0]?.node;
  return objectLiterals(source).find((literal) => literal.node === argument);
}

describe("Pi process-session module boundaries", () => {
  it("keeps the adapter delegated and lets only the spawn module reach the prompt builder", () => {
    expect(importReferences(sessionSource).length).toBeGreaterThan(0);
    expect(importReferences(spawnSource).length).toBeGreaterThan(0);
    expect(forbiddenImports(sessionSource, importsUpperDomainPromptBlock)).toEqual([]);
    expect(forbiddenImports(spawnSource, importsUpperDomainPromptBlock)).toEqual([]);
    expect(hasImportResolvingTo(sessionSource, SPAWN_PATH)).toBe(true);
    expect(hasImportResolvingTo(sessionSource, TURN_PATH)).toBe(true);
    expect(hasImportResolvingTo(sessionSource, REPLAY_PATH)).toBe(true);
    expect(hasImportResolvingTo(sessionSource, join(SESSION_DIR, "process-events.ts"))).toBe(true);
    expect(hasImportResolvingTo(sessionSource, PROMPT_SYSTEM_PROMPT_PATH)).toBe(false);
    expect(hasImportResolvingTo(spawnSource, PROMPT_SYSTEM_PROMPT_PATH)).toBe(true);
    expect(hasImportResolvingTo(spawnSource, join(SESSION_DIR, "process-runner.ts"))).toBe(true);
    expect(variableDeclarations(sessionSource, { name: "processStdout" })).toEqual([]);
    expect(variableDeclarations(spawnSource, { name: "processStdout" })).toEqual([]);
    expect(switchExpressionsOn(sessionSource, "event.type")).toEqual([]);
    expect(switchExpressionsOn(spawnSource, "event.type")).toEqual([]);
    expect(hasExport(turnSource, "completePiTurn", { kind: "function" })).toBe(true);
    expect(hasExport(replaySource, "applyPiReplayTranscriptEvent", { kind: "function" })).toBe(true);
  });

  it("imports no memory/computer/browse domain module and delegates the builder input", () => {
    expect(importSpecifiers(sessionSource).length).toBeGreaterThan(5);
    expect(forbiddenImports(sessionSource, importsForbiddenDomain)).toEqual([]);
    expect(forbiddenImports(spawnSource, importsForbiddenDomain)).toEqual([]);

    const builderCalls = callsMatching(spawnSource, {
      callee: "buildProcessSystemPrompt",
      args: [{ kind: "object" }],
    });
    expect(builderCalls).toHaveLength(1);
    const builderInput = objectLiteralArgumentOf(spawnSource, builderCalls[0]!);
    expect(builderInput).toBeDefined();
    const builderMembers = new Map(
      builderInput!.members.map((member) => [member.name, member.text]),
    );
    expect(builderMembers.get("graphDispatchAgent")).toBe(
      "graphDispatchAgent: graphDispatch?.request?.agent",
    );
    expect(builderMembers.get("workerToolAllowed")).toBe(
      "workerToolAllowed: workerTools ? (name) => piWorkerToolAllowed(name, workerTools) : undefined",
    );

    expect(hasCall(sessionSource, { calleeName: "buildMemoryContext" })).toBe(false);
    expect(hasCall(spawnSource, { calleeName: "buildMemoryContext" })).toBe(false);
    expect(hasCall(spawnSource, { calleeName: "buildComputerContext" })).toBe(false);
    expect(hasCall(spawnSource, { calleeName: "buildBrowseContext" })).toBe(false);
    expect(existsSync(join(SESSION_DIR, "process-system-prompt.ts"))).toBe(false);
    expect(existsSync(SESSION_PATH)).toBe(true);
  });

  it("delegates orphan recovery to the sidecar-recovery module", () => {
    expect(hasImportResolvingTo(sessionSource, ORPHAN_RECOVERY_PATH)).toBe(true);
    expect(hasImportResolvingTo(orphanRecoverySource, RECOVERY_PATH)).toBe(true);
    expect(
      hasCall(sessionSource, { calleeName: "recoverOrphanedProcessSessions" }),
    ).toBe(true);
    expect(
      callsMatching(orphanRecoverySource, {
        calleeName: "createRecoveredProcessRecord",
        argCount: 1,
        args: ["id"],
      }),
    ).toHaveLength(1);
    expect(
      callsMatching(orphanRecoverySource, {
        calleeName: "replayRecoveredSessionEvents",
        argCount: 3,
        args: ["record", "events", { kind: "object" }],
      }),
    ).toHaveLength(1);

    expect(forbiddenImports(recoverySource, "./process-session.ts")).toEqual([]);
    expect(forbiddenImports(orphanRecoverySource, "./process-session.ts")).toEqual([]);
    expect(importReferences(recoverySource).length).toBeGreaterThan(0);
    expect(hasExport(recoverySource, "createRecoveredProcessRecord", { kind: "function" })).toBe(
      true,
    );
    expect(hasExport(recoverySource, "replayRecoveredSessionEvents", { kind: "function" })).toBe(
      true,
    );
  });

  it("injects the process runner instead of spawning inside the adapter", () => {
    expect(hasImportResolvingTo(sessionSource, RUNNER_PATH)).toBe(true);
    expect(hasImportResolvingTo(spawnSource, RUNNER_PATH)).toBe(true);
    expect(callsMatching(sessionSource, { calleeName: "launchPiProcess" })).toEqual([]);
    expect(hasCall(sessionSource, { calleeName: "spawnPiProcessSession" })).toBe(true);
    const launchCalls = awaitedLaunchCalls(spawnSource);
    expect(launchCalls).toHaveLength(1);
    const launchInput = objectLiteralArgumentOf(spawnSource, launchCalls[0]!);
    expect(launchInput).toBeDefined();
    const inputMembers = new Set(launchInput!.members.map((member) => member.name));
    expect(inputMembers.has("eventBridgeOf")).toBe(true);
    expect(inputMembers.has("onEvent")).toBe(true);
    expect(forbiddenImports(sessionSource, "node:child_process")).toEqual([]);
    expect(forbiddenImports(spawnSource, "node:child_process")).toEqual([]);

    expect(
      interfaceDeclarations(runnerSource, { name: "LaunchPiProcessInput", exported: true }),
    ).toHaveLength(1);
    expect(hasExport(runnerSource, "LaunchPiProcessInput", { kind: "interface" })).toBe(true);
    const launchDeclarations = functionDeclarations(runnerSource, {
      name: "launchPiProcess",
      exported: true,
    });
    expect(launchDeclarations).toHaveLength(1);
    expect(launchDeclarations[0]?.async).toBe(true);
    const inputFields = new Set(
      propertyDeclarations(runnerSource, {
        owner: "LaunchPiProcessInput",
        ownerKind: "interface",
      }).map((property) => property.name),
    );
    const inputMethods = new Set(
      methodDeclarations(runnerSource, {
        owner: "LaunchPiProcessInput",
        ownerKind: "interface",
      }).map((method) => method.name),
    );
    for (const field of ["command", "tmpDir"]) {
      expect(inputFields.has(field), field).toBe(true);
    }
    for (const method of ["eventBridgeOf", "onEvent"]) {
      expect(inputMethods.has(method), method).toBe(true);
    }
    expect(importReferences(runnerSource).length).toBeGreaterThan(0);
    expect(
      forbiddenImports(runnerSource, (specifier) =>
        ["memory/", "computer/", "browse/"].some((segment) => specifier.includes(segment))
      ),
    ).toEqual([]);
  });

  it("keeps prompt helpers behavior without the removed continuation serializer", () => {
    const messages = [
      message("assistant", [{ type: "text", text: "done" }]),
      message("assistant", [{ type: "reasoning", text: "why" }, { type: "text", text: "final" }], "stop"),
    ];
    expect(extractLastAssistantText(messages)).toBe("final");
    expect(isFinalTurn(messages)).toBe(true);
    expect(isFinalTurn([message("assistant", [{ type: "tool", tool: "bash" }])])).toBe(false);
  });

  it("ignores text parts whose runtime text is not a string", () => {
    const malformed = message("assistant", [{ type: "text", text: 42 }], "stop");
    expect(extractLastAssistantText([malformed])).toBe("");
    expect(isFinalTurn([malformed])).toBe(false);

    const mixed = message(
      "assistant",
      [{ type: "text" }, { type: "text", text: "ok" }],
      "stop",
    );
    expect(extractLastAssistantText([mixed])).toBe("ok");
    expect(isFinalTurn([mixed])).toBe(true);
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

describe("process-session AST guard controls", () => {
  it("flags forbidden imports in fixtures and ignores comments and strings", () => {
    const violating = parseSourceText([
      'import { buildMemoryContext } from "../../memory/context.ts";',
      'import { spawn } from "node:child_process";',
    ].join("\n"), "fixture.ts");
    const benign = parseSourceText([
      '// import { buildMemoryContext } from "../../memory/context.ts";',
      'const note = "from \\"node:child_process\\" ../browse/tools.ts";',
      'import { buildProcessSystemPrompt } from "../../prompt/process-system-prompt.ts";',
    ].join("\n"), "fixture.ts");
    expect(
      forbiddenImports(violating, importsForbiddenDomain).map((reference) => reference.specifier),
    ).toEqual(["../../memory/context.ts"]);
    expect(forbiddenImports(violating, "node:child_process")).toHaveLength(1);
    expect(forbiddenImports(benign, importsForbiddenDomain)).toEqual([]);
    expect(forbiddenImports(benign, "node:child_process")).toEqual([]);
    expect(importSpecifiers(benign)).toEqual(["../../prompt/process-system-prompt.ts"]);
  });

  it("detects calls, declarations, switches and awaited launches in fixtures but not comments or strings", () => {
    const violating = parseSourceText([
      'const record = createRecoveredProcessRecord(id);',
      'replayRecoveredSessionEvents(record, events, {});',
      'buildMemoryContext(options);',
      'const processStdout = process.stdout;',
      'switch (event.type) { default: break; }',
      'void launchPiProcess({});',
      'async function run() { await launchPiProcess({}); }',
    ].join("\n"));
    expect(
      callsMatching(violating, {
        calleeName: "createRecoveredProcessRecord",
        args: ["id"],
      }),
    ).toHaveLength(1);
    expect(
      callsMatching(violating, {
        calleeName: "replayRecoveredSessionEvents",
        args: ["record", "events", { kind: "object" }],
      }),
    ).toHaveLength(1);
    expect(hasCall(violating, { calleeName: "buildMemoryContext" })).toBe(true);
    expect(variableDeclarations(violating, { name: "processStdout" })).toHaveLength(1);
    expect(switchExpressionsOn(violating, "event.type")).toHaveLength(1);
    expect(callsMatching(violating, { calleeName: "launchPiProcess" })).toHaveLength(2);
    expect(awaitedLaunchCalls(violating)).toHaveLength(1);

    const benign = parseSourceText([
      '// buildMemoryContext(options); createRecoveredProcessRecord(id);',
      '// switch (event.type) {}',
      'const note = "buildMemoryContext(options); const processStdout = 1; switch (event.type) {}";',
    ].join("\n"));
    expect(callsMatching(benign, { calleeName: "createRecoveredProcessRecord" })).toEqual([]);
    expect(hasCall(benign, { calleeName: "buildMemoryContext" })).toBe(false);
    expect(variableDeclarations(benign, { name: "processStdout" })).toEqual([]);
    expect(switchExpressionsOn(benign, "event.type")).toEqual([]);
    expect(awaitedLaunchCalls(benign)).toEqual([]);
  });
});
