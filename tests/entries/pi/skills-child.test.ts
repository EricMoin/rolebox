/**
 * Pi child-process skill discovery.
 *
 * A spawned subagent child is seeded through ROLEBOX_ACTIVE_AGENT with its own
 * agent id (here a nested subagent id). `resources_discover` must resolve that
 * seeded id and return only the skill directories registered for it, not the
 * union of every role/subagent directory.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import initExtension from "../../../src/entries/pi.ts";
import { roleFunctionsMap } from "../../../src/resolver/registry.ts";

const PARENT_YAML = `\
name: Parent
description: Parent role
prompt: |
  You are parent.
skills:
  - parent-kit
subagents:
  - name: child
    description: Child role
    prompt: |
      You are child.
    skills:
      - child-kit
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
  handlers: Map<string, (...args: any[]) => any>;
  allHandlers: Map<string, Array<(...args: any[]) => any>>;
  commands: string[];
}

function createMockPi(sessionDir: string): MockPi {
  const handlers = new Map<string, (...args: any[]) => any>();
  const allHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands: string[] = [];
  const pi: any = {
    on: (event: string, handler: (...args: any[]) => any) => {
      handlers.set(event, handler);
      allHandlers.set(event, [...(allHandlers.get(event) ?? []), handler]);
    },
    registerTool: () => {},
    registerCommand: (name: string) => {
      commands.push(name);
    },
    registerShortcut: () => {},
    appendEntry: () => {},
    setModel: async () => true,
    getAllTools: () => [],
    sendMessage: () => {},
    sendUserMessage: () => {},
    ctx: { sessionDir },
  };
  return { pi, handlers, allHandlers, commands };
}

let workspace: string;
let mockPi: MockPi;
let originalCwd: string;
let originalPiDir: string | undefined;
let originalEngineRecovery: string | undefined;
let originalDataDir: string | undefined;
let originalActiveAgent: string | undefined;

beforeAll(async () => {
  originalCwd = process.cwd();
  originalPiDir = process.env.PI_CODING_AGENT_DIR;
  originalEngineRecovery = process.env.ROLEBOX_ENGINE_RECOVERY;
  originalDataDir = process.env.ROLEBOX_DATA_DIR;
  originalActiveAgent = process.env.ROLEBOX_ACTIVE_AGENT;

  workspace = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-pi-skills-child-")));
  const roleboxDir = join(workspace, "rolebox");

  const parentDir = join(roleboxDir, "parent");
  mkdirSync(join(parentDir, "skills", "parent-kit"), { recursive: true });
  writeFileSync(join(parentDir, "role.yaml"), PARENT_YAML, "utf-8");
  writeSkill(
    join(parentDir, "skills", "parent-kit", "SKILL.md"),
    "Parent local skill",
  );

  const childDir = join(parentDir, "subagents", "child");
  mkdirSync(join(childDir, "skills", "child-kit"), { recursive: true });
  writeSkill(
    join(childDir, "skills", "child-kit", "SKILL.md"),
    "Child local skill",
  );

  const otherDir = join(roleboxDir, "other");
  mkdirSync(join(otherDir, "skills", "other-kit"), { recursive: true });
  writeFileSync(join(otherDir, "role.yaml"), OTHER_YAML, "utf-8");
  writeSkill(
    join(otherDir, "skills", "other-kit", "SKILL.md"),
    "Other local skill",
  );

  process.env.PI_CODING_AGENT_DIR = join(workspace, "pi-agent");
  process.env.ROLEBOX_ENGINE_RECOVERY = "off";
  process.env.ROLEBOX_DATA_DIR = join(workspace, "rolebox-data");
  process.env.ROLEBOX_ACTIVE_AGENT = "parent--child";
  process.chdir(workspace);

  mockPi = createMockPi(join(workspace, "sessions"));
  await initExtension(mockPi.pi);
});

afterAll(async () => {
  try {
    for (const handler of mockPi.allHandlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown" }, {});
    }
  } catch {
    // Best-effort teardown after a failing assertion.
  }
  roleFunctionsMap.delete("parent");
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

describe("Pi child-process skill discovery", () => {
  it("returns only the seeded subagent's own skill paths", async () => {
    const handler = mockPi.handlers.get("resources_discover");
    expect(handler).toBeFunction();
    const result = await handler!(
      { type: "resources_discover", reason: "startup" },
      {
        sessionManager: {
          getSessionId: () => "child-session",
          getEntries: () => [],
        },
      },
    );
    expect(result.skillPaths).toEqual([
      join(workspace, "rolebox", "parent", "subagents", "child", "skills", "child-kit"),
    ]);
  });

  it("does not register the top-level /rolebox-reload command in a child process", () => {
    expect(mockPi.commands).not.toContain("rolebox-reload");
    expect(mockPi.commands).not.toContain("role");
  });
});
