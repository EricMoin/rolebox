import { describe, expect, it } from "vitest";
import { createPiHostState } from "../../../../src/platform/adapters/pi/host-state.ts";

describe("Pi host state capture", () => {
  it("captures real session_start/model_select contexts without legacy pi.ctx", () => {
    const host = createPiHostState({});
    expect(host.context()).toBeUndefined();
    expect(host.sessionDir()).toBeUndefined();

    const registry = { find: () => undefined };
    const startedModel = { provider: "host-provider", id: "host-model" };
    host.captureEvent(
      { type: "session_start", reason: "startup" },
      {
        cwd: "/workspace/demo",
        modelRegistry: registry,
        model: startedModel,
        sessionManager: {
          getSessionId: () => "sess-live",
          getSessionDir: () => "/custom/session-dir",
        },
      },
    );
    expect(host.sessionId()).toBe("sess-live");
    expect(host.sessionDir()).toBe("/custom/session-dir");
    expect(host.cwd()).toBe("/workspace/demo");
    expect(host.model()).toBe(startedModel);
    expect(host.modelRegistry()).toBe(registry);

    const selectedModel = { provider: "other-provider", id: "other-model" };
    host.captureEvent(
      { type: "model_select", model: selectedModel },
      { model: startedModel, sessionManager: { getSessionId: () => "sess-live" } },
    );
    expect(host.model()).toBe(selectedModel);
  });

  it("keeps legacy pi.ctx/pi.sessionDir fallbacks for older hosts and mocks", () => {
    const host = createPiHostState({
      ctx: {
        sessionDir: "/legacy/dir",
        model: { provider: "legacy-provider", id: "legacy-model" },
        modelRegistry: { find: () => undefined },
        sessionManager: { getSessionId: () => "legacy-session" },
      },
      sessionDir: "/top-level/legacy",
    });
    expect(host.sessionDir()).toBe("/legacy/dir");
    expect(host.sessionId()).toBe("legacy-session");
    expect(host.model()).toEqual({ provider: "legacy-provider", id: "legacy-model" });
    expect(host.modelRegistry()).toBeDefined();
  });
});
