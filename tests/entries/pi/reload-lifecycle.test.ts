/**
 * Pi reload lifecycle — session_shutdown disposes rolebox state and a fresh
 * extension instance restores the session's persisted default role before
 * `resources_discover` runs.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";

const DOCTOR_YAML = `\
name: Doctor
description: Default role
prompt: |
  You are doctor.
skills:
  - doctor-kit
`;

const OTHER_YAML = `\
name: Other
description: Other role
prompt: |
  You are other.
skills:
  - other-kit
`;

function writeSkill(filePath: string, description: string): void {
  writeFileSync(
    filePath,
    `---\ndescription: ${description}\n---\n${description} instructions.\n`,
    "utf-8",
  );
}

interface MockPi {
  pi: any;
  allHandlers: Map<string, Array<(...args: any[]) => any>>;
  entries: unknown[];
}

function createMockPi(sessionDir: string, entries: unknown[]): MockPi {
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  let entrySeq = 0;
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", id: `e${++entrySeq}`, customType, data });
    },
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, allHandlers, entries };
}

let workspace: string;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

function sessionCtx(sessionID: string, entries: unknown[]) {
  return {
    cwd: workspace,
    directory: workspace,
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionID,
      getEntries: () => entries,
    },
  };
}

async function runHandlers(
  mockPi: MockPi,
  eventName: string,
  event: unknown,
  ctx: unknown,
): Promise<void> {
  for (const handler of mockPi.allHandlers.get(eventName) ?? []) {
    await handler(event, ctx);
  }
}

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-reload-lifecycle-")));
  const roleboxDir = join(workspace, "rolebox");
  for (const [roleId, yaml, skill] of [
    ["doctor", DOCTOR_YAML, "doctor-kit"],
    ["other", OTHER_YAML, "other-kit"],
  ] as const) {
    const roleDir = join(roleboxDir, roleId);
    mkdirSync(join(roleDir, "skills", skill), { recursive: true });
    writeFileSync(join(roleDir, "role.yaml"), yaml, "utf-8");
    writeSkill(join(roleDir, "skills", skill, "SKILL.md"), `${skill} skill`);
  }
  mkdirSync(join(workspace, ".rolebox"), { recursive: true });
  writeFileSync(
    join(workspace, ".rolebox", "config.json"),
    JSON.stringify({ defaultRole: "doctor" }),
    "utf-8",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  delete process.env.ROLEBOX_ACTIVE_AGENT;
  process.chdir(workspace);
});

afterAll(async () => {
  roleFunctionsMap.delete("doctor");
  roleFunctionsMap.delete("other");
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  if (originalEngineRecovery === undefined) delete process.env.ROLEBOX_ENGINE_RECOVERY;
  else process.env.ROLEBOX_ENGINE_RECOVERY = originalEngineRecovery;
  if (originalDataDir === undefined) delete process.env.ROLEBOX_DATA_DIR;
  else process.env.ROLEBOX_DATA_DIR = originalDataDir;
  if (originalActiveAgent === undefined) delete process.env.ROLEBOX_ACTIVE_AGENT;
  else process.env.ROLEBOX_ACTIVE_AGENT = originalActiveAgent;
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("Pi reload lifecycle", () => {
  it("disposes the old runtime on session_shutdown and restores the persisted role on the fresh instance", async () => {
    const entries: unknown[] = [];
    const sessionID = "reload-lifecycle-session";

    const first = createMockPi(join(workspace, "sessions-1"), entries);
    await initExtension(first.pi);
    const firstCtx = sessionCtx(sessionID, entries);
    await runHandlers(first, "session_start", { type: "session_start", reason: "startup" }, firstCtx);
    expect(entries).toContainEqual({
      type: "custom",
      id: expect.any(String),
      customType: "rolebox-active-role",
      data: { id: "doctor" },
    });

    // The host reload flow tears down the old extension runtime first.
    await runHandlers(first, "session_shutdown", { type: "session_shutdown", reason: "reload" }, firstCtx);

    const second = createMockPi(join(workspace, "sessions-2"), entries);
    await initExtension(second.pi);
    const secondCtx = sessionCtx(sessionID, entries);
    await runHandlers(second, "session_start", { type: "session_start", reason: "reload" }, secondCtx);

    let prompt = "Base prompt";
    for (const handler of second.allHandlers.get("before_agent_start") ?? []) {
      const result = await handler({ systemPrompt: prompt, prompt: "" }, secondCtx);
      if (result && typeof result.systemPrompt === "string") prompt = result.systemPrompt;
    }
    expect(prompt).toContain("You are doctor.");

    const discover = second.allHandlers.get("resources_discover")?.[0];
    expect(discover).toBeFunction();
    const resources = await discover!(
      { type: "resources_discover", reason: "reload" },
      secondCtx,
    );
    expect(resources.skillPaths).toEqual([
      join(workspace, "rolebox", "doctor", "skills", "doctor-kit"),
    ]);
    expect(resources.skillPaths).not.toContain(
      join(workspace, "rolebox", "other", "skills", "other-kit"),
    );

    await runHandlers(second, "session_shutdown", { type: "session_shutdown", reason: "quit" }, secondCtx);
  });
});
