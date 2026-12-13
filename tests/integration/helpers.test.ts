/**
 * Regression tests for the integration test harness (helpers.ts).
 *
 * Covers the harness guarantees product tests rely on: plugin hooks are wired,
 * fixture files exist, temp directories are removed by cleanup(), and
 * cleanupTestState() resets the shared module-level state.
 */

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import {
  createTestContext,
  cleanupTestState,
  MINIMAL_PRIMARY_ID,
  type TestContext,
} from "./helpers.ts";
import { managerMap, pendingCorrections } from "../../src/core/composition.ts";
import { roleFunctionsMap } from "../../src/resolver/registry.ts";

// ── State cleanup ───────────────────────────────────────────────────────────

beforeEach(() => {
  cleanupTestState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Tests ───────────────────────────────────────────────────────────────────

describe("createTestContext", () => {
  it("returns a hooks object with expected plugin hook methods", async () => {
    const ctx: TestContext = await createTestContext();
    try {
      const hooks = ctx.hooks;
      // Core hooks that the rolebox composition populates
      expect(typeof hooks["tool.execute.before"]).toBe("function");
      expect(typeof hooks["tool.execute.after"]).toBe("function");
      expect(typeof hooks["experimental.chat.system.transform"]).toBe("function");
      expect(typeof hooks["chat.message"]).toBe("function");
      expect(typeof hooks["experimental.session.compacting"]).toBe("function");
      expect(typeof hooks.event).toBe("function");
      expect(typeof hooks.config).toBe("function");
      expect(typeof hooks.dispose).toBe("function");
    } finally {
      await ctx.cleanup();
    }
  });

  it("creates YAML fixture files in the temp directory", async () => {
    const ctx = await createTestContext();
    try {
      const primaryYaml = `${ctx.tmpDir}/${MINIMAL_PRIMARY_ID}/role.yaml`;
      const subagentYaml = `${ctx.tmpDir}/test-primary--helper/role.yaml`;
      expect(existsSync(primaryYaml)).toBe(true);
      expect(existsSync(subagentYaml)).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("cleans up the temp directory after cleanup()", async () => {
    const ctx = await createTestContext();
    const tmpDir = ctx.tmpDir;

    // Temp dir should exist before cleanup
    expect(existsSync(tmpDir)).toBe(true);

    await ctx.cleanup();

    // Temp dir should be removed after cleanup
    expect(existsSync(tmpDir)).toBe(false);
  });

  it("makes cleanup() idempotent after removing the temp directory", async () => {
    const ctx = await createTestContext();
    const tmpDir = ctx.tmpDir;
    await ctx.cleanup();
    expect(existsSync(tmpDir)).toBe(false);

    await expect(ctx.cleanup()).resolves.toBeUndefined();
    expect(existsSync(tmpDir)).toBe(false);
  });

  it("supports hooks.tool.execute.before — can intercept tool calls", async () => {
    const ctx = await createTestContext();
    try {
      const output = { args: { command: "echo hello" } };
      await ctx.hooks["tool.execute.before"]!(
        { tool: "bash", sessionID: "test-session-int", callID: "call-1" },
        output,
      );
      // The hook should not alter the args (no transform in play)
      expect(output.args.command).toBe("echo hello");
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("cleanupTestState", () => {
  it("clears shared maps and pending corrections between tests", () => {
    managerMap.set("workspace", {} as never);
    pendingCorrections.set("session", "stale correction");
    roleFunctionsMap.set("role", []);

    cleanupTestState();

    expect(managerMap.size).toBe(0);
    expect(pendingCorrections.size).toBe(0);
    expect(roleFunctionsMap.size).toBe(0);
  });

  it("creates a fresh context directory after cleanupTestState()", async () => {
    const ctx1 = await createTestContext();
    const firstDir = ctx1.tmpDir;
    await ctx1.cleanup();
    cleanupTestState();

    const ctx2 = await createTestContext();
    try {
      expect(ctx2.tmpDir).not.toBe(firstDir);
      expect(existsSync(ctx2.tmpDir)).toBe(true);
    } finally {
      await ctx2.cleanup();
    }
  });
});

describe("concurrent contexts", () => {
  it("two createTestContext calls use separate directories", async () => {
    const ctx1 = await createTestContext();
    const ctx2 = await createTestContext();
    try {
      expect(ctx1.tmpDir).not.toBe(ctx2.tmpDir);
      expect(existsSync(ctx1.tmpDir)).toBe(true);
      expect(existsSync(ctx2.tmpDir)).toBe(true);
    } finally {
      await Promise.all([ctx1.cleanup(), ctx2.cleanup()]);
    }
  });
});
