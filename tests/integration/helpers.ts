import { beforeEach as resetBeforeEach } from "vitest";
/**
 * Shared integration test harness for rolebox.
 *
 * Provides:
 *   - createMockClient()        – minimal OpencodeClient mock
 *   - makeMinimalRole()         – pre-resolved primary ResolvedRole
 *   - makeMinimalSubagent()     – pre-resolved subagent ResolvedRole
 *   - createTestContext()       – temp dir + YAML fixtures + PluginCore init
 *   - cleanupTestState()        – reset module-level singletons between tests
 *
 * Usage:
 *   import { createTestContext, cleanupTestState } from "./helpers.ts";
 *
 *   beforeEach(() => { cleanupTestState(); });
 *
 *   it("does something", async () => {
 *     const ctx = await createTestContext();
 *     try {
 *       // use ctx.hooks, ctx.client, ctx.roleId etc.
 *     } finally { await ctx.cleanup(); }
 *   });
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { createPluginHooks, managerMap, pendingCorrections } from "../../src/core/composition.ts";
import { roleFunctionsMap } from "../../src/resolver/registry.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../src/types.ts";
import { RoleMode } from "../../src/constants.ts";
import { fullCapabilities } from "../../src/platform/capabilities.ts";
import type { CanonicalEvent, CanonicalEventType } from "../../src/platform/ports/event-bridge.ts";
import { OpencodeSessionAdapter, type OpencodeClient } from "../helpers/session-adapter.ts";
import { createTempWorkspace } from "../helpers/temp-workspace.ts";

// ── Constants ──────────────────────────────────────────────────────────────

/** Prefix used by mkdtempSync for integration test temp dirs. */
const TMPDIR_PREFIX = "rolebox-int-";

/** Name of the minimal primary role created during setup. */
export const MINIMAL_PRIMARY_ID = "test-primary";

/** Name of the minimal subagent created during setup. */
export const MINIMAL_SUBAGENT_ID = "test-primary--helper";

// ── Mock Client ────────────────────────────────────────────────────────────

/**
 * Create a minimal mock OpencodeClient suitable for testing PluginCore.
 *
 * All session methods return resolved promises with a predictable shape.
 * Individual tests can override specific methods via `vi.doMock()` or
 * direct property assignment after receiving the client.
 */
export function createMockClient(): OpencodeClient {
  return {
    session: {
      create: vi.fn(() =>
        Promise.resolve({ data: { id: "test-session-1" }, error: undefined }),
      ),
      prompt: vi.fn(() =>
        Promise.resolve({ data: { parts: [{ type: "text", text: "ok" }] }, error: undefined }),
      ),
      promptAsync: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      messages: vi.fn(() =>
        Promise.resolve({ data: [], error: undefined }),
      ),
      status: vi.fn(() =>
        Promise.resolve({ data: {}, error: undefined }),
      ),
      abort: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      get: vi.fn(() =>
        Promise.resolve({ data: { id: "test-session-1" }, error: undefined }),
      ),
      delete: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      list: vi.fn(() =>
        Promise.resolve({ data: [], error: undefined }),
      ),
      fork: vi.fn(() =>
        Promise.resolve({ data: { id: "forked-session" }, error: undefined }),
      ),
      init: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      command: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      shell: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      todo: vi.fn(() =>
        Promise.resolve({ data: [], error: undefined }),
      ),
      children: vi.fn(() =>
        Promise.resolve({ data: [], error: undefined }),
      ),
      update: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      diff: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      summarize: vi.fn(() =>
        Promise.resolve({ data: { summary: "" }, error: undefined }),
      ),
      message: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      revert: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      unrevert: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      unshare: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
      share: vi.fn(() =>
        Promise.resolve({ data: undefined, error: undefined }),
      ),
    },
    global: {} as any,
    project: {} as any,
    pty: {} as any,
    config: {} as any,
    tool: {} as any,
    instance: {} as any,
    path: {} as any,
    vcs: {} as any,
    command: {} as any,
    provider: {} as any,
    find: {} as any,
    file: {} as any,
    app: {} as any,
    mcp: {} as any,
    lsp: {} as any,
    formatter: {} as any,
    tui: {} as any,
    auth: {} as any,
    event: {} as any,
    postSessionIdPermissionsPermissionId: vi.fn(() =>
      Promise.resolve({ data: undefined, error: undefined }),
    ),
  } as unknown as OpencodeClient;
}

// ── Fixture Builders ────────────────────────────────────────────────────────

/**
 * The raw YAML content for the minimal primary role.
 * Written to `{tmpDir}/{roleId}/role.yaml` by createTestContext().
 */
export const MINIMAL_PRIMARY_YAML = `\
name: Test Primary
description: Primary test role for integration tests
prompt: |
  You are a test primary agent for integration testing.
  Your purpose is to verify that PluginCore initializes correctly.
subagents:
  - name: Helper
    description: A helper subagent for integration tests
    prompt: |
      You are a helper agent for integration testing.
`;

/**
 * The raw YAML content for the minimal helper subagent role.
 * Written to `{tmpDir}/{subagentId}/role.yaml` by createTestContext().
 */
export const MINIMAL_SUBAGENT_YAML = `\
name: Helper
description: A helper subagent for integration tests
mode: subagent
prompt: |
  You are a helper agent for integration testing.
`;

/**
 * Create a pre-resolved primary ResolvedRole (no YAML parsing needed).
 *
 * Matches MINIMAL_PRIMARY_YAML so tests that bootstrap from real files
 * and tests that pass pre-resolved roles behave identically.
 */
export function makeMinimalRole(overrides?: Partial<ResolvedRole>): ResolvedRole {
  return {
    id: MINIMAL_PRIMARY_ID,
    config: {
      name: "Test Primary",
      description: "Primary test role for integration tests",
      prompt: "You are a test primary agent for integration testing.\n",
      mode: RoleMode.Primary,
    },
    prompt: "You are a test primary agent for integration testing.\n",
    skills: [],
    functions: [],
    references: [],
    subagents: [makeMinimalSubagent()],
    ...overrides,
  };
}

/**
 * Create a pre-resolved ResolvedSubAgent for the helper.
 *
 * Matches MINIMAL_SUBAGENT_YAML.
 */
export function makeMinimalSubagent(
  overrides?: Partial<ResolvedSubAgent>,
): ResolvedSubAgent {
  return {
    id: MINIMAL_SUBAGENT_ID,
    config: {
      name: "Helper",
      description: "A helper subagent for integration tests",
      prompt: "You are a helper agent for integration testing.\n",
    },
    prompt: "You are a helper agent for integration testing.\n",
    skills: [],
    functions: [],
    references: [],
    subagents: [],
    parentId: MINIMAL_PRIMARY_ID,
    inheritedFrom: {},
    ...overrides,
  };
}

// ── State Management ───────────────────────────────────────────────────────

/**
 * Reset all module-level singletons and mocks between tests.
 *
 * Call this in a `beforeEach` block to ensure clean state for each test case.
 * Without it, consecutive tests share the same DispatchManager, LoopCoordinator,
 * and other cached state from createPluginHooks().
 */
export function cleanupTestState(): void {
  managerMap.clear();
  pendingCorrections.clear();
  roleFunctionsMap.clear();
  vi.restoreAllMocks();
}

// ── Test Context ───────────────────────────────────────────────────────────

/**
 * Everything returned by createTestContext().
 */
export interface TestContext {
  /** Temporary directory path (cleaned up on ctx.cleanup()). */
  tmpDir: string;
  /** The plugin hooks object returned by createPluginHooks(). */
  hooks: IntegrationPluginHooks;
  /** The mock client used during initialization. */
  client: OpencodeClient;
  /** The resolved role that was injected into PluginCore. */
  role: ResolvedRole;
  /** The role ID for the primary test role. */
  roleId: string;
  /**
   * Cleanup function — disposes the plugin hooks (closing core services and
   * the hot-reload watcher), removes tmpDir and resets state. Idempotent safe.
   */
  cleanup: () => Promise<void>;
}

/** Local host-shaped view of the handlers `createPluginHooks` returns. */
export interface IntegrationPluginHooks {
  event?: (input: { event: unknown }) => Promise<void>;
  "chat.message"?: (
    input: { agent?: string; sessionID: string },
    output: { parts: Array<{ type: string; text?: string }> },
  ) => Promise<void>;
  "tool.execute.before"?: (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: Record<string, unknown> },
  ) => Promise<void>;
  "tool.execute.after"?: (
    input: { sessionID?: string; tool?: string; args?: unknown },
    output: unknown,
  ) => Promise<void>;
  "experimental.chat.system.transform"?: (
    input: { sessionID?: string; agent?: string },
    output: { system: string[] },
  ) => Promise<void>;
  "experimental.session.compacting"?: (
    input: { sessionID: string },
    output: { context: string[]; prompt?: string },
  ) => Promise<void>;
  dispose?: () => Promise<void>;
}

/** Canonical passthrough normalizer for events already in `{ type, properties }` shape. */
function normalizeCanonicalTestEvent(raw: unknown): CanonicalEvent {
  const event =
    typeof raw === "object" && raw !== null
      ? (raw as { type?: unknown; properties?: unknown })
      : {};
  const rawType = typeof event.type === "string" ? event.type : "unknown";
  const properties =
    typeof event.properties === "object" && event.properties !== null && !Array.isArray(event.properties)
      ? { ...(event.properties as Record<string, unknown>) }
      : {};
  return { type: rawType as CanonicalEventType, rawType, properties };
}

/**
 * Create a fully initialized test context: temp directory with role YAML
 * fixtures + real PluginCore initialized via createPluginHooks().
 *
 * The temp directory contains:
 *   {tmpDir}/test-primary/role.yaml
 *   {tmpDir}/test-primary--helper/role.yaml
 *
 * YAML files are written for documentation and potential bootstrap-based
 * testing, while the actual PluginCore init uses pre-resolved ResolvedRole
 * objects for speed and reliability.
 *
 * @example
 *   it("initializes hooks", async () => {
 *     const ctx = await createTestContext();
 *     try {
 *       expect(ctx.hooks).toBeDefined();
 *       expect(ctx.hooks["tool.execute.before"]).toBeDefined();
 *     } finally { await ctx.cleanup(); }
 *   });
 */
export async function createTestContext(): Promise<TestContext> {
  const workspace = createTempWorkspace({ prefix: TMPDIR_PREFIX });
  const tmpDir = workspace.dir;

  try {
    // ── Write YAML fixture files ───────────────────────────────────────
    const primaryDir = path.join(tmpDir, MINIMAL_PRIMARY_ID);
    const subagentDir = path.join(tmpDir, `${MINIMAL_PRIMARY_ID}--helper`);

    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(subagentDir, { recursive: true });

    // ── Create resolver context dirs (required by HotReloadService guard) ──
    const globalSkillsDir = path.join(tmpDir, "skills");
    const configDir = path.join(tmpDir, "config");
    const builtinDir = path.join(tmpDir, "builtin");
    mkdirSync(globalSkillsDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(builtinDir, { recursive: true });

    writeFileSync(path.join(primaryDir, "role.yaml"), MINIMAL_PRIMARY_YAML, "utf-8");
    writeFileSync(path.join(subagentDir, "role.yaml"), MINIMAL_SUBAGENT_YAML, "utf-8");

    // ── Prepare pre-resolved roles ─────────────────────────────────────
    const role = makeMinimalRole();
    const subagent = makeMinimalSubagent();

    // role.subagents is already populated by makeMinimalRole(), but write
    // it through the ResolvedRole for clarity:
    role.subagents = [subagent];

    // ── Clear any leftover state ───────────────────────────────────────
    // Do NOT call cleanupTestState() here since that clears roleFunctionsMap
    // which is needed across the test lifecycle. The caller owns cleanup.
    roleFunctionsMap.clear();

    // ── Create hooks via production composition ─────────────────────────
    const client = createMockClient();
    const resolvedRoles = [role];
    const hooks = await createPluginHooks({
      resolvedRoles,
      session: new OpencodeSessionAdapter(client),
      roleFunctionsMap,
      directory: tmpDir,
      roleboxDir: tmpDir,
      globalSkillsDir,
      configDir,
      builtinDir,
      capabilities: fullCapabilities(),
      normalizeEvent: normalizeCanonicalTestEvent,
    }) as unknown as IntegrationPluginHooks;

    // Teardown order is LIFO: disposers registered later run first. Register
    // the singleton reset first so disposing the hooks/core (and its hot-reload
    // watcher) always runs BEFORE the temp tree is removed.
    workspace.onDispose(() => {
      managerMap.delete(tmpDir);
    }, "reset integration singleton state");
    workspace.trackDisposable(
      {
        dispose: async () => {
          await hooks.dispose?.();
        },
      },
      "plugin hooks",
    );

    let cleanupPromise: Promise<void> | undefined;
    const cleanup = (): Promise<void> => {
      cleanupPromise ??= workspace.dispose().then(
        () => undefined,
        () => undefined,
      );
      return cleanupPromise;
    };

    return {
      tmpDir,
      hooks,
      client,
      role,
      roleId: role.id,
      cleanup,
    };
  } catch (error) {
    // A failed setup still owns its temp tree; release it best-effort.
    await workspace.dispose().catch(() => undefined);
    throw error;
  }
}

resetBeforeEach(() => vi.resetModules());
