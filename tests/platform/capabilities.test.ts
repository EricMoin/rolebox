
import { describe, it, expect } from "vitest";
import {
  codexCapabilities,
  dshCapabilities,
  fullCapabilities,
  minimalCapabilities,
  opencodeCapabilities,
  piCapabilities,
} from "../../src/platform/capabilities.ts";
import {
  PLATFORM_REGISTRY,
  resolvePlatformCapabilities,
} from "../../src/platform/registry.ts";

// ── Declarations ────────────────────────────────────────────────────────────
// These lock the contract that replaced the old `defaultCapabilities()`:
// every host declares its own set, and no host inherits opencode's by omission.

describe("platform capability declarations", () => {
  it("each declaration self-identifies with its platform id", () => {
    expect(opencodeCapabilities().platformId).toBe("opencode");
    expect(piCapabilities().platformId).toBe("pi");
    expect(dshCapabilities().platformId).toBe("dsh");
    expect(codexCapabilities().platformId).toBe("codex");
  });

  it("opencode does not claim in-session role switching", () => {
    // The old doc comment said "all features are supported"; it never was true.
    expect(opencodeCapabilities().hasRoleSwitch).toBe(false);
    expect(piCapabilities().hasRoleSwitch).toBe(true);
    expect(dshCapabilities().hasRoleSwitch).toBe(true);
  });

  it("declares the OpenCode 2.x production capability surface", () => {
    expect(opencodeCapabilities()).toMatchObject({
      platformId: "opencode",
      hasSessionCreate: true,
      hasSessionAbort: true,
      hasBackgroundTasks: true,
      hasMultiStepTools: true,
      hasEventStream: true,
      hasSessionFork: false,
      hasSessionStatus: false,
      hasAgentFileSync: false,
      hasRoleSwitch: false,
    });
  });

  it("provides the full reference set as an explicit test helper", () => {
    const full = fullCapabilities();
    expect(full).toMatchObject({
      platformId: "opencode",
      hasBackgroundTasks: true,
      hasSessionFork: true,
      hasSessionCreate: true,
      hasSessionAbort: true,
      hasAgentFileSync: true,
      hasMultiStepTools: true,
      hasEventStream: true,
      hasSessionStatus: true,
      hasRoleSwitch: false,
    });
    expect(fullCapabilities("custom").platformId).toBe("custom");
    expect(full).not.toEqual(opencodeCapabilities());
  });

  it("declares Pi's implemented session create/fork/abort operations", () => {
    const pi = piCapabilities();
    expect(pi.hasSessionCreate).toBe(true);
    expect(pi.hasSessionFork).toBe(true);
    expect(pi.hasSessionAbort).toBe(true);
    expect(pi.hasAgentFileSync).toBe(false);
  });

  it("every registry descriptor carries a capability declaration", () => {
    for (const descriptor of PLATFORM_REGISTRY) {
      expect(typeof descriptor.capabilities).toBe("function");
      expect(descriptor.capabilities().platformId).toBe(descriptor.id);
    }
  });
});

// ── Resolution ──────────────────────────────────────────────────────────────

describe("resolvePlatformCapabilities", () => {
  it("answers a known platform with its own declared set", () => {
    expect(resolvePlatformCapabilities("opencode")).toEqual(opencodeCapabilities());
    expect(resolvePlatformCapabilities("pi")).toEqual(piCapabilities());
    expect(resolvePlatformCapabilities("dsh")).toEqual(dshCapabilities());
    expect(resolvePlatformCapabilities("codex")).toEqual(codexCapabilities());
  });

  it("answers every registered platform, not just the named ones", () => {
    for (const descriptor of PLATFORM_REGISTRY) {
      expect(resolvePlatformCapabilities(descriptor.id).platformId).toBe(descriptor.id);
    }
  });

  it("degrades an unknown platform to minimal instead of opencode", () => {
    const caps = resolvePlatformCapabilities("some-new-harness");
    expect(caps).toEqual(minimalCapabilities("some-new-harness"));
    expect(caps.platformId).toBe("some-new-harness");
    expect(caps.hasSessionCreate).toBe(false);
    expect(caps.hasBackgroundTasks).toBe(false);
    expect(caps).not.toEqual(opencodeCapabilities());
  });

  it("degrades an omitted platform id to minimal, never to opencode", () => {
    const caps = resolvePlatformCapabilities();
    expect(caps).toEqual(minimalCapabilities("unknown"));
    expect(caps.platformId).toBe("unknown");
    expect(caps).not.toEqual(opencodeCapabilities());
  });

  it("keeps opencode reachable by name", () => {
    // Fail-closed must not make the supported host unreachable.
    const caps = resolvePlatformCapabilities("opencode");
    expect(caps.hasBackgroundTasks).toBe(true);
    expect(caps.hasSessionCreate).toBe(true);
    expect(caps.hasAgentFileSync).toBe(false);
    expect(caps).toEqual(opencodeCapabilities());
  });
});
