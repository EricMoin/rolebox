import { describe, expect, it } from "vitest";
import { createOpencodeConfigHandler } from "../../../../src/platform/adapters/opencode/hook-config.ts";
import { STOP_LOOP_COMMAND, STOP_LOOP_SIGNAL } from "../../../../src/loop/constants.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../../../src/types.ts";

function subAgent(overrides: Partial<ResolvedSubAgent> = {}): ResolvedSubAgent {
  return {
    id: "helper",
    config: {
      name: "Helper",
      description: "Helper description",
      prompt: "You are the helper.",
      model: "provider/model",
      color: "blue",
      variant: "fast",
      temperature: 0.2,
      top_p: 0.9,
      tools: { read: true },
      permission: { deny: ["bash"] },
    },
    prompt: "You are the helper.",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    parentId: "emperor",
    inheritedFrom: {},
    ...overrides,
  };
}

function role(subagents: ResolvedSubAgent[] = []): ResolvedRole {
  return {
    id: "emperor",
    config: {
      name: "Emperor",
      description: "The ruler",
      prompt: "You are the emperor.",
    },
    prompt: "You are the emperor.",
    skills: [],
    functions: [],
    references: [],
    subagents,
  };
}

describe("createOpencodeConfigHandler", () => {
  it("registers roles, recursive subagents and the default stop-loop command", async () => {
    const nested = subAgent({
      id: "nested",
      config: {
        name: "Nested",
        description: "Nested description",
        prompt: "You are nested.",
      },
      prompt: "You are nested.",
      parentId: "helper",
    });
    const handler = createOpencodeConfigHandler([role([subAgent({ subagents: [nested] })])]);
    const document: Record<string, unknown> = {};

    await handler(document);

    const agents = document.agent as Record<string, Record<string, unknown>>;
    expect(agents["emperor"]).toMatchObject({
      prompt: "You are the emperor.",
      mode: "primary",
    });
    expect(agents["helper"]).toEqual({
      prompt: "You are the helper.",
      mode: "subagent",
      hidden: true,
      description: "Helper description",
      model: "provider/model",
      color: "blue",
      variant: "fast",
      temperature: 0.2,
      top_p: 0.9,
      tools: { read: true },
      permission: { bash: "deny" },
    });
    expect(agents["nested"]).toEqual({
      prompt: "You are nested.",
      mode: "subagent",
      hidden: true,
      description: "Nested description",
    });
    const commands = document.command as Record<string, unknown>;
    expect(commands[STOP_LOOP_COMMAND]).toEqual({
      template: STOP_LOOP_SIGNAL,
      description: "Stop the active loop",
    });
  });

  it("keeps a host-defined stop-loop command", async () => {
    const handler = createOpencodeConfigHandler([role()]);
    const commands: Record<string, unknown> = {
      [STOP_LOOP_COMMAND]: { template: "host-template", description: "Host command" },
    };
    const document: Record<string, unknown> = { command: commands };

    await handler(document);

    expect((document.command as Record<string, unknown>)[STOP_LOOP_COMMAND]).toEqual({
      template: "host-template",
      description: "Host command",
    });
  });
});
