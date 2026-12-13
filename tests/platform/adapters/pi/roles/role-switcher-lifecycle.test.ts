import { describe, expect, it, vi } from "vitest";
import { wireRoleSwitcher } from "../../../../../src/platform/adapters/pi/roles/role-switcher.ts";
import { createActiveAgentRef } from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import type { PiAgentRegistrar } from "../../../../../src/platform/adapters/pi/roles/agent-registrar.ts";

describe("wireRoleSwitcher — host unsubscribe lifecycle (P3-6)", () => {
  it("retains and invokes host unsubscribe functions on teardown and session_shutdown", async () => {
    const handlers = new Map<string, (event?: unknown, ctx?: unknown) => Promise<unknown> | unknown>();
    const unsubs = new Map<string, ReturnType<typeof vi.fn>>();
    const pi = {
      on: vi.fn((name: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
        handlers.set(name, handler);
        const unsub = vi.fn();
        unsubs.set(name, unsub);
        return unsub;
      }),
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      appendEntry: vi.fn(),
    };
    const registrar = {
      getRegisteredAgents: () => [
        {
          id: "role-a",
          name: "Role A",
          description: "A role",
          systemPrompt: "You are A.",
        },
      ],
    } as unknown as PiAgentRegistrar;
    const activeAgent = createActiveAgentRef();
    const wiring = wireRoleSwitcher({ pi, registrar, activeAgent });

    expect(pi.on).toHaveBeenCalledWith("before_agent_start", expect.any(Function));
    expect(pi.on).toHaveBeenCalledWith("session_start", expect.any(Function));
    expect(pi.on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));

    // Unknown persisted role stays on the base agent and does not throw.
    await handlers.get("session_start")?.(
      { type: "session_start", reason: "resume" },
      {
        sessionManager: {
          getEntries: () => [
            { customType: "rolebox-active-role", data: { id: "role-deleted" } },
          ],
        },
      },
    );
    expect(activeAgent.get()).toBeNull();

    handlers.get("session_shutdown")?.();
    expect(unsubs.get("before_agent_start")).toHaveBeenCalledTimes(1);
    expect(unsubs.get("session_start")).toHaveBeenCalledTimes(1);

    wiring.unsubscribe();
    expect(unsubs.get("session_shutdown")).toHaveBeenCalledTimes(1);
    // Repeated teardown is a safe no-op.
    wiring.unsubscribe();
    expect(unsubs.get("session_shutdown")).toHaveBeenCalledTimes(1);
  });
});
