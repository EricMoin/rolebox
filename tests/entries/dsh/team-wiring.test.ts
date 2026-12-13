/**
 * Unit coverage for the extracted dsh team wiring module
 * (`src/platform/adapters/dsh/entry/team-wiring.ts`).
 *
 * The full wired path is exercised through `tests/entries/dsh/team-entry.test.ts`;
 * this test pins the module's own gating surface and lifecycle controls.
 */

import { describe, expect, it, vi } from "vitest";
import { createDshTeamWiring } from "../../../src/platform/adapters/dsh/entry/team-wiring.ts";
import type { Logger } from "../../../src/logger.ts";
import type { DshPluginContext } from "../../../src/platform/adapters/dsh/entry/plugin-contract.ts";

function deps(overrides: Partial<Parameters<typeof createDshTeamWiring>[0]> = {}) {
  const warn = vi.fn();
  const log = { warn, debug: vi.fn(), info: vi.fn() } as unknown as Logger;
  const ctx = {
    get: (service: string) => {
      expect(service).toBe("agentLoop");
      return undefined;
    },
    tools: {},
    sessions: {},
    subagents: {},
  } as unknown as DshPluginContext;
  return {
    warn,
    values: {
      ctx,
      log,
      registrar: {} as Parameters<typeof createDshTeamWiring>[0]["registrar"],
      resolvedRoles: [],
      activeRole: {
        get: () => null,
        has: () => false,
        set: () => {},
        snapshot: () => new Map(),
        flush: async () => {},
      },
      activeRoleStore: { saveSync: () => {} },
      actingRole: () => null,
      refreshSkillCatalog: () => {},
      contextOptions: {
        roles: () => [],
        activeRole: () => null,
        session: () => undefined,
        tools: () => [],
      },
      workerBoundary: undefined,
      currentAgentRegistry: () => undefined,
      rolePromptWired: false,
      sessionPersistence: undefined,
      ...overrides,
    },
  };
}

describe("dsh team wiring module", () => {
  it("degrades to no team tools when required host capabilities are missing", () => {
    const fixture = deps();
    const wiring = createDshTeamWiring(fixture.values);

    expect(wiring.wired).toBe(false);
    expect(wiring.tools).toEqual({});
    expect(fixture.warn).toHaveBeenCalledWith(
      "Durable DSH team sessions disabled — required host capabilities were not mounted at boot",
      expect.objectContaining({
        rolePromptWired: false,
        sessionPersistence: false,
        agentLoop: false,
      }),
    );
  });

  it("exposes idempotent stopping and shutdown controls", () => {
    const fixture = deps();
    const wiring = createDshTeamWiring(fixture.values);
    expect(wiring.isStopping()).toBe(false);
    wiring.markStopping();
    wiring.markStopping();
    expect(wiring.isStopping()).toBe(true);
    wiring.stopSubscriptions();
    wiring.stopSubscriptions();
    wiring.clearRuntimes();
    wiring.clearRuntimes();
    expect(wiring.disposeRuntimes()).toEqual([]);
  });

  it("does not subscribe to session events when the host cannot run teams", () => {
    const on = vi.fn();
    const fixture = deps();
    const ctx = fixture.values.ctx as unknown as { on: typeof on };
    ctx.on = on;
    const wiring = createDshTeamWiring({ ...fixture.values, ctx: ctx as unknown as DshPluginContext });
    expect(wiring.wired).toBe(false);
    expect(on).not.toHaveBeenCalled();
  });
});
