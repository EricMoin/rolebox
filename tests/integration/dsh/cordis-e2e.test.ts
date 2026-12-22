
/**
 * dsh cordis e2e tests — boot the rolebox plugin on a REAL
 * `@deepseek-ai/cordis` Context (a devDependency) with fake `tools`,
 * `sessions`, and `subagents` services mounted as cordis `Service`
 * subclasses.
 *
 * This is the integration layer above the fake-ctx unit tests
 * (tests/entries/dsh/entry.test.ts) and the mocked-service dispatch tests
 * (tests/platform/adapters/dsh/execution/dispatch.test.ts): it exercises the REAL cordis loading path —
 * `ctx.plugin()` with the plugin's `inject` dependency list, zod `Config`
 * validated through cordis's `~standard` resolution (contract §2.3/§2.4),
 * the fiber lifecycle, and the disposer collected on fiber dispose.
 *
 * Verifies (subtask 9 of the dsh adaptation strategy):
 *   - `ctx.plugin(roleboxPlugin, config)` boots on a real cordis Context
 *     with the three injected services mounted; `inject` resolves
 *   - roles are discovered/resolved from a temp rolebox dir and registered
 *     as subagent providers (provider name == role id)
 *   - tools are registered into `ctx.tools` (the compiled dsh tool set,
 *     incl. the OUTCOME graph tool face: graph_declare / graph_submit_outcome
 *     / graph_audit / graph_status — and NOT the retired legacy entries)
 *   - an invalid config is rejected by cordis's config validation
 *   - fiber dispose cleans up tool registrations + providers
 *   - the REAL `@deepseek-ai/dsh-system-prompt` SystemPrompt service mounted
 *     on the cordis Context: the `rolebox:role` section + `rolebox:context`
 *     entry register into it, and `systemPrompt.assemble({ agent: { id:
 *     sessionId }, scope: {} })` — the real harness context shape — renders
 *     the ACTIVE role's system prompt (with its `## Available skills` and
 *     `## Available references` sections) after a switcher activation, and drops
 *     it again after the role is cleared
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Context, Service } from "@deepseek-ai/cordis";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import SystemPrompt, { renderPrompt } from "@deepseek-ai/dsh-system-prompt";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import roleboxPlugin from "../../../src/entries/dsh.ts";
import type { DshPluginDisposer } from "../../../src/entries/dsh.ts";
import type { DshToolDefinition } from "../../../src/platform/adapters/dsh/tools/tool-factory.ts";
import {
  DshAgentRegistrar,
  type DshSubagentActivation,
  type DshSubagentActivationSpec,
  type DshSubagentCapabilities,
  type DshSubagentProvider,
  type DshSubagentRun,
  type DshSubagentStartRequest,
  type DshResolvedSubagentStartRequest,
} from "../../../src/platform/adapters/dsh/roles/agent-registrar.ts";
import {
  DshSystemPromptAdapter,
  type DshSystemPromptRegistry,
} from "../../../src/platform/adapters/dsh/context/system-prompt.ts";
import { createActiveRoleRef } from "../../../src/platform/adapters/dsh/roles/role-switcher.ts";
import type { DshWebRouteLike } from "../../../src/platform/adapters/dsh/web/routes/web-role-switch-route.ts";

// ── Fake cordis services (mounted as real Service subclasses) ──────────────

/**
 * Fake `ctx.tools` service: records every registered tool definition and
 * returns disposers that remove them (mirrors the real ToolRuntime surface,
 * contract §3.1 `register(definition): () => void`).
 */
class FakeToolsService extends Service {
  readonly tools: DshToolDefinition[] = [];

  constructor(ctx: Context) {
    super(ctx, "tools");
  }

  register(def: DshToolDefinition): () => void {
    this.tools.push(def);
    return () => {
      const i = this.tools.indexOf(def);
      if (i >= 0) this.tools.splice(i, 1);
    };
  }
}

/**
 * Fake `ctx.subagents` service (contract §4.3 `SubagentRuntime`): a catalog
 * seam (`registerProvider`/`getProvider`/`list`) plus `startActivation()`.
 * `startActivation()` mirrors the REAL 0.2.x runtime
 * (`packages/subagent/subagent/src/index.ts:269-284`): it resolves the named
 * provider from the catalog (fail loud when absent) and then routes on
 * `prepareContinuable` exactly as the real service does —
 *
 *   - a provider that DECLARES it runs dsh's LOCAL path (`manager.startLocal`,
 *     `packages/subagent/subagent/src/manager.ts:379`): the runtime composes the
 *     child itself and NEVER calls the provider's `start()`. Every rolebox agent
 *     provider declares it, so this is the path a graph dispatch takes;
 *   - a provider without it runs the EXTERNAL path: `start()` is called with the
 *     resolved request, which the runtime has stamped with the versioned
 *     one-shot `descriptor` (`SUBAGENT_DESCRIPTOR_VERSION === 2`).
   *
 * A graph dispatch therefore round-trips through the runtime composition rather
 * than through a provider's `start()`, so a regression that reintroduces the
 * removed `start(name, request)` seam surfaces here. Records every activation
 * for assertions.
 *
 * Host providers seeded by the fixture live in a SEPARATE {@link hostProviders}
 * map (not the rolebox agent catalog) so the plugin's `registeredAgents` stat
 * still equals `providers.size` and fiber dispose still empties `providers`.
 */
class FakeSubagentsService extends Service {
  readonly providers = new Map<string, DshSubagentProvider>();
  readonly hostProviders = new Map<string, DshSubagentProvider>();
  readonly started: Array<{ name: string; spec: DshSubagentActivationSpec }> = [];

  constructor(ctx: Context) {
    super(ctx, "subagents");
  }

  registerProvider(provider: DshSubagentProvider): () => void {
    this.providers.set(provider.name, provider);
    return () => {
      this.providers.delete(provider.name);
    };
  }

  /** Seed a fixture host provider (the terminal `spawn` delegate). */
  registerHostProvider(provider: DshSubagentProvider): void {
    this.hostProviders.set(provider.name, provider);
  }

  getProvider(name: string): DshSubagentProvider | undefined {
    return this.providers.get(name) ?? this.hostProviders.get(name);
  }

  list(): string[] {
    return [...this.providers.keys(), ...this.hostProviders.keys()];
  }

  async startActivation(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation> {
    this.started.push({ name: spec.provider, spec });
    // Resolve the rolebox provider from the catalog and fail loud when it is
    // absent — the real runtime's `expectProvider` behavior.
    const provider = this.providers.get(spec.provider);
    if (!provider) {
      throw new Error(
        `FakeSubagentsService: no subagent provider registered for "${spec.provider}"`,
      );
    }
    const childId = spec.childId ?? `fake-child-${String(this.started.length)}`;
    const prepareContinuable = provider.prepareContinuable;
    if (prepareContinuable !== undefined) {
      // LOCAL path: the provider contributes only a creation spec. The runtime
      // owns identity, composition, prompt delivery and disposal, so the
      // provider's own `start()` is deliberately NOT called here.
      await prepareContinuable({
        sessionId: childId,
        parent: spec.request.parent,
        signal: spec.signal,
      });
      return {
        childId,
        messageId: `fake-message-${childId}`,
        result: Promise.resolve({ output: [], stopReason: "completed" }),
        dispose: async () => {},
      };
    }
    // EXTERNAL path: stamp the detached one-shot descriptor exactly as the real
    // runtime does (SUBAGENT_DESCRIPTOR_VERSION === 2,
    // dsh-subagent/lib/types/descriptor.d.ts:43) and call the provider's start.
    const start = provider.start;
    if (start === undefined) {
      throw new Error(
        `FakeSubagentsService: provider "${spec.provider}" declares neither prepareContinuable nor start`,
      );
    }
    const resolved: DshResolvedSubagentStartRequest = {
      ...spec.request,
      label: spec.label,
      signal: spec.signal,
      descriptor: { version: 2, mode: "one-shot", provider: spec.provider },
    };
    const run = await start(resolved);
    return { childId: run.id, result: run.result, dispose: run.dispose };
  }
}

/**
 * Fake host `spawn` provider — the terminal delegate rolebox's registered
 * agent providers forward to. `DshAgentRegistrar.buildProvider().start()`
 * resolves it by name via `ctx.subagents.getProvider("spawn")` and returns
 * its run, so the node result the graph materializes is produced HERE (not by
 * {@link FakeSubagentsService}). Seeded into every boot fixture.
 */
class FakeSpawnProvider implements DshSubagentProvider {
  readonly name = "spawn";
  readonly capabilities: DshSubagentCapabilities = {
    agentOptions: false,
    agentPreset: false,
    outputSchema: false,
    depthLimit: false,
  };
  readonly inheritsParentContext = false;
  /** Requests received post-descriptor stamp (proves the delegation landed). */
  readonly started: DshSubagentStartRequest[] = [];

  async start(request: DshSubagentStartRequest): Promise<DshSubagentRun> {
    this.started.push(request);
    const descriptor = request.descriptor as { provider?: string } | undefined;
    const provider = descriptor?.provider ?? "unknown";
    return {
      id: `dsh-e2e-spawn-${provider}`,
      result: Promise.resolve({
        stopReason: "completed",
        output: [{ type: "text", text: `dsh e2e worker for ${provider} finished` }],
      }),
      dispose: async () => {},
    };
  }
}

/**
 * Fake `ctx.sessions` service (contract §4.1 `SessionStore`): minimal
 * structural surface consumed by `DshSessionAdapter`.
 */
class FakeSessionsService extends Service {
  constructor(ctx: Context) {
    super(ctx, "sessions");
  }

  create(id?: string) {
    return {
      id: id ?? "e2e-session",
      seq: 0,
      events: [],
      header: { cwd: process.cwd() },
      append: () => ({ type: "log/only", seq: 0 } as never),
      deriveMessages: () => [],
    };
  }

  get() {
    return undefined;
  }

  list() {
    return [];
  }

  fork() {
    return { id: "e2e-fork", seq: 0, events: [] } as never;
  }
}

/**
 * Fake `ctx.agents` service (the live-agent registry, contract §4.2): a STRICT
 * double. It resolves a sentinel live `Agent` ONLY for session ids it has been
 * told about (`register`) and returns `undefined` for every other id — exactly
 * the live registry's behavior. A permissive resolve-anything stub would mask
 * a dispatch that asks for a non-session id (the `callId` fallback or the
 * graph-scoped budget key) by handing it a bogus parent; the strict double
 * makes that failure surface as DshParentUnresolvedError. Records the ids
 * requested. Mounted in `bootPlugin` so the plugin's probed `parentResolver`
 * can resolve the required `SubagentStartRequest.parent` — without it, dsh
 * dispatch fails loud by design.
 */
class FakeAgentsService extends Service {
  readonly requested: string[] = [];
  private readonly known = new Set<string>();

  constructor(ctx: Context, knownIds: readonly string[] = []) {
    super(ctx, "agents");
    for (const id of knownIds) this.known.add(id);
  }

  /** Mark a session id as live so `get(id)` resolves the sentinel for it. */
  register(id: string): void {
    this.known.add(id);
  }

  get(id: string) {
    this.requested.push(id);
    if (!this.known.has(id)) return undefined;
    return { id, inject: () => undefined };
  }
}

/**
 * Fake `ctx.webServer` service (the dsh host web server seam, contract §4.4):
 * captures every `register(route)` call so tests can drive the plugin's own
 * `/rolebox` role-switch route handler — the ONLY reachable surface for the
 * `DshRoleSwitcher` constructed inside `apply()` (the same pattern as
 * tests/entries/dsh/entry.test.ts).
 */
class FakeWebServerService extends Service {
  readonly routes: DshWebRouteLike[] = [];

  constructor(ctx: Context) {
    super(ctx, "webServer");
  }

  register(route: DshWebRouteLike): () => void {
    this.routes.push(route);
    return () => {
      const i = this.routes.indexOf(route);
      if (i >= 0) this.routes.splice(i, 1);
    };
  }
}

// ── Minimal HTTP doubles for driving the registered /rolebox route handler ──
//
// No node:http server is ever created — the handler is invoked directly with
// IncomingMessage/ServerResponse doubles, matching
// tests/platform/adapters/dsh/web/routes/role-switch-route.test.ts and tests/entries/dsh/entry.test.ts.

/** Minimal IncomingMessage double: url/method + data/end/error listeners. */
class MockReq {
  url: string;
  method: string;
  private listeners = new Map<string, Array<(chunk?: unknown) => void>>();

  constructor(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  on(event: string, cb: (chunk?: unknown) => void) {
    const arr = this.listeners.get(event) ?? [];
    arr.push(cb);
    this.listeners.set(event, arr);
    return this;
  }

  /** Emit a body chunk to registered `data` listeners. */
  push(chunk: string): void {
    const buf = Buffer.from(chunk);
    for (const cb of this.listeners.get("data") ?? []) cb(buf);
  }

  /** Emit `end` to registered listeners. */
  finish(): void {
    for (const cb of this.listeners.get("end") ?? []) cb();
  }
}

/** Minimal ServerResponse double: records status/headers/body. */
class MockRes {
  statusCode = 0;
  headers: Record<string, string> = {};
  body = "";
  headersSent = false;

  writeHead(status: number, headers: Record<string, string>) {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  end(text = "") {
    this.body = text;
    return this;
  }
}

/** Invoke a route handler with a mock req/res and await completion. */
async function invoke(
  handler: DshWebRouteLike["handler"],
  method: string,
  path: string,
  body?: string,
): Promise<{ status: number; text: string }> {
  const req = new MockReq(method, path);
  const res = new MockRes();
  const pending = handler(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
  );
  if (body !== undefined) req.push(body);
  req.finish();
  await pending;
  return { status: res.statusCode, text: res.body };
}

// ── Fixtures ───────────────────────────────────────────────────────────────

let tmpDir: string;
let oldCwd: string;
let oldDshHome: string | undefined;

const SIMPLE_ROLE = [
  "name: Tester",
  "description: e2e role for the cordis boot test",
  "prompt: You are the tester.",
].join("\n");

// ── Real-registry fixture: a primary role carrying skills + references ─────
//
// The resolver turns `skills:` + the `references/` dir into the role's
// systemPrompt via buildAgentPrompt (prompt/builder.ts), which renders the
// `## Available skills` and `## Available references` sections. The prompt and the
// descriptions deliberately avoid `{{` so the registry's strict
// renderPrompt interpolation never trips.

const PROMPTER_ROLE = [
  "name: Prompter",
  "description: e2e role with skills and references for the real-registry test",
  "prompt: You are the prompter for the real registry test.",
  "skills:",
  "  - checklist",
].join("\n");

const CHECKLIST_SKILL = [
  "---",
  "name: checklist",
  "description: A checklist skill for the prompter role.",
  "---",
  "# Checklist",
  "Follow the checklist before answering.",
  "",
].join("\n");

const GUIDELINES_REFERENCE = [
  "---",
  "description: Prompting guidelines for the prompter role.",
  "---",
  "# Guidelines",
  "Be concise and cite sources.",
  "",
].join("\n");

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "rolebox-dsh-cordis-"));
  // Isolate the dsh home (LoopStore persists under `configDir`) and the
  // working dir (result sidecars + engine state land under `.rolebox/state`)
  // into the temp dir so the test never touches the real ~/.dsh or the repo.
  oldDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(tmpDir, "dsh-home");
  oldCwd = process.cwd();
  process.chdir(tmpDir);
});

afterEach(() => {
  process.chdir(oldCwd);
  if (oldDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = oldDshHome;
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeRoleYaml(roleId: string, body: string): void {
  const roleDir = join(tmpDir, roleId);
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, "role.yaml"), body, "utf-8");
}

/**
 * Wrap the plugin's async `apply` so the boot awaits its real completion
 * signal instead of guessing with a wall-clock delay.
 */
function captureApply(): { wrapped: typeof roleboxPlugin; applied: Promise<DshPluginDisposer> } {
  let resolveApplied!: (disposer: DshPluginDisposer) => void;
  let rejectApplied!: (error: unknown) => void;
  const applied = new Promise<DshPluginDisposer>((resolve, reject) => {
    resolveApplied = resolve;
    rejectApplied = reject;
  });
  const wrapped = {
    ...roleboxPlugin,
    apply: async (c: unknown, cfg: unknown) => {
      try {
        const d = await roleboxPlugin.apply(c as never, cfg as never);
        resolveApplied(d);
        return d;
      } catch (error) {
        rejectApplied(error);
        throw error;
      }
    },
  };
  return { wrapped, applied };
}

/**
 * Boot the plugin on a real cordis Context: mount the three fake services,
 * then `ctx.plugin(roleboxPlugin, config)`. The default export is the cordis
 * Object plugin `{ name, inject, Config, apply }`; `apply` is wrapped to
 * capture the disposer (and its stats) that cordis collects as the fiber
 * effect. Returns the context, the fake services, the fiber, and the
 * captured disposer.
 */
async function bootPlugin(config: Record<string, unknown> = {}) {
  const ctx = new Context();
  const tools = new FakeToolsService(ctx);
  const subagents = new FakeSubagentsService(ctx);
  const sessions = new FakeSessionsService(ctx);
  // the plugin's dispatch adapter resolves the required parent Agent
  // from this live-agent registry, so mount it in the default boot fixture.
  const agents = new FakeAgentsService(ctx);
  // Terminal host provider rolebox's registered agent providers delegate to;
  // without it a graph dispatch rejects DshSpawnNotWiredError.
  const spawn = new FakeSpawnProvider();
  subagents.registerHostProvider(spawn);

  const { wrapped, applied } = captureApply();
  const [fiber, disposer] = await Promise.all([
    ctx.plugin(wrapped as never, config as never),
    applied,
  ]);

  return { ctx, tools, subagents, sessions, agents, spawn, fiber, disposer };
}

/**
 * Boot the plugin on a real cordis Context in the FULL-profile shape: the
 * three fake services PLUS a fake host `webServer` service (so the plugin
 * registers its `/rolebox` role-switch route — the reachable surface for the
 * internal switcher) and the REAL `@deepseek-ai/dsh-system-prompt`
 * SystemPrompt service mounted via `ctx.plugin(SystemPrompt, {})` (cordis
 * loads the Service subclass, validating its schemastery `Config` through
 * `~standard` — the exact path a dsh full profile uses for the
 * `system-prompt` bundle row). Returns the context, the fakes, the mounted
 * SystemPrompt service, the fiber, and the captured disposer.
 */
async function bootPromptFixture(config: Record<string, unknown> = {}) {
  const ctx = new Context();
  const tools = new FakeToolsService(ctx);
  const subagents = new FakeSubagentsService(ctx);
  const sessions = new FakeSessionsService(ctx);
  const webServer = new FakeWebServerService(ctx);
  // Same terminal host provider as bootPlugin (delegation target).
  const spawn = new FakeSpawnProvider();
  subagents.registerHostProvider(spawn);

  // The real registry service, mounted BEFORE the plugin so `apply()`'s
  // probeSystemPrompt finds it on the ctx. The `{}` config is validated
  // through the service's schemastery `Config` (~standard), every field
  // optional — defaults applied.
  await ctx.plugin(PersistedSessionDataService as never, {} as never);
  await ctx.plugin(SessionProjectionRegistry as never, {} as never);
  await ctx.plugin(SystemPrompt as never, {} as never);
  const systemPrompt = ctx.systemPrompt;

  const { wrapped, applied } = captureApply();
  const [fiber, disposer] = await Promise.all([
    ctx.plugin(wrapped as never, config as never),
    applied,
  ]);

  return { ctx, tools, subagents, sessions, webServer, systemPrompt, spawn, fiber, disposer };
}

/**
 * Execute a registered tool definition with a dsh exec context. When
 * `sessionId` is supplied the context carries a live agent + session (the
 * shape the real harness passes), so `toCanonicalContext` resolves the
 * canonical `sessionID` from the session — NOT the `callId` fallback
 * (tool-factory.ts:518). Omitting it keeps the legacy minimal shape for tools
 * that never read the session.
 */
function runTool(
  tool: DshToolDefinition | undefined,
  args: Record<string, unknown>,
  sessionId?: string,
): Promise<unknown> {
  expect(tool, "expected a registered tool definition").toBeDefined();
  return tool!.execute(args, {
    signal: new AbortController().signal,
    callId: "e2e-call-1",
    deferContext: () => {},
    concludeTurn: () => {},
    ...(sessionId !== undefined
      ? {
          agent: {
            id: sessionId,
            session: { id: sessionId, header: { cwd: process.cwd() } },
          },
        }
      : {}),
  });
}

// ── Real cordis boot ───────────────────────────────────────────────────────

describe("rolebox plugin on a real cordis Context", () => {
  it("boots via ctx.plugin(), resolves roles, registers tools and providers", async () => {
    writeRoleYaml("tester", SIMPLE_ROLE);
    const { tools, subagents, fiber, disposer } = await bootPlugin({
      roleboxDir: tmpDir,
    });

    // inject resolved: the plugin activated and apply() ran.
    expect(disposer).toBeDefined();
    expect(disposer!.stats.dispatchMode).toBe("dsh");
    expect(disposer!.stats.loopWired).toBe(true);

    // Roles resolved from the temp rolebox dir.
    expect(disposer!.stats.discovered).toBeGreaterThanOrEqual(1);
    expect(disposer!.stats.resolved).toBeGreaterThanOrEqual(1);
    expect(disposer!.stats.resolvedRoles.map((r) => r.id)).toContain("tester");

    // The resolved role became a subagent provider (name == role id).
    expect(subagents.providers.size).toBeGreaterThanOrEqual(1);
    expect([...subagents.providers.keys()]).toContain("tester");
    expect(disposer!.stats.registeredAgents).toBe(subagents.providers.size);

    // Tools registered into ctx.tools — incl. the OUTCOME graph tool face.
    expect(tools.tools.length).toBeGreaterThanOrEqual(1);
    expect(disposer!.stats.registeredTools).toBe(tools.tools.length);
    const names = new Set(tools.tools.map((t) => t.name));
    expect(names.has("graph_declare")).toBe(true);
    expect(names.has("graph_submit_outcome")).toBe(true);
    expect(names.has("graph_audit")).toBe(true);
    expect(names.has("graph_status")).toBe(true);
    // The legacy construction/execution entries are NOT assembled.
    expect(names.has("graph_create")).toBe(false);
    expect(names.has("graph_run")).toBe(false);

    await fiber.dispose();
  });

  it("rejects an invalid config through cordis's ~standard validation", async () => {
    writeRoleYaml("tester", SIMPLE_ROLE);
    const ctx = new Context();
    new FakeToolsService(ctx);
    new FakeSubagentsService(ctx);
    new FakeSessionsService(ctx);

    let err: unknown;
    try {
      await ctx.plugin(roleboxPlugin as never, { roleboxDir: 42 } as never);
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(String((err as Error)?.message ?? err)).toMatch(/roleboxDir|invalid config/i);
  });

  it("fiber dispose cleans up tool registrations and providers", async () => {
    writeRoleYaml("tester", SIMPLE_ROLE);
    const { tools, subagents, fiber } = await bootPlugin({
      roleboxDir: tmpDir,
    });
    expect(tools.tools.length).toBeGreaterThanOrEqual(1);
    expect(subagents.providers.size).toBeGreaterThanOrEqual(1);

    await fiber.dispose();

    // Tool disposers ran synchronously during unload; the registrar's
    // fire-and-forget unregister settles asynchronously.
    expect(tools.tools).toHaveLength(0);
    await vi.waitFor(() => expect(subagents.providers.size).toBe(0));
  });

  /**
   * Regression: opening the graph runtime must not touch the optional
   * confinement services as bare properties. The graph runtime is opened
   * lazily by the FIRST graph tool call, so a boot-only test cannot see that
   * path at all — this invokes a graph tool and requires the normal business
   * answer rather than an activation failure.
   *
   * The cordis guard itself ("cannot get property ... without inject") only
   * fires inside the plugin's own fiber proxy, not on the root Context this
   * fixture holds, so the guard is reproduced directly against the exported
   * probes in tests/platform/adapters/dsh/tools/tool-factory.test.ts instead of here.
   */
  it("opening the graph runtime does not require the optional confinement services", async () => {
    writeRoleYaml("tester", SIMPLE_ROLE);
    const { tools, fiber } = await bootPlugin({ roleboxDir: tmpDir });

    const status = tools.tools.find((t) => t.name === "graph_status");
    expect(status).toBeDefined();
    const reading = await status!.execute(
      { graph_id: "no-such-graph", format: "json" },
      {
        // The canonical context is derived from the running AGENT's session
        // header (`toCanonicalContext` reads `agent.session.header.cwd`), and
        // the graph runtime requires that workspace to be absolute — so this
        // is mounted in the real run-time shape rather than as loose fields.
        agent: { id: "tester", session: { id: "ses_e2e", header: { cwd: realpathSync(tmpDir) } } },
        callId: "m1",
        signal: new AbortController().signal,
      } as never,
    );
    // The normal business answer: the tool wrapper reports the store query's
    // "unknown graph" refusal (rather than an activation/confinement failure).
    expect(reading).toBe("graph_status failed: Unknown graph in the selected scope");

    await fiber.dispose();
  });
});

function writePrompterRoleFixture(): void {
  writeRoleYaml("prompter", PROMPTER_ROLE);
  mkdirSync(join(tmpDir, "prompter", "skills", "checklist"), { recursive: true });
  writeFileSync(
    join(tmpDir, "prompter", "skills", "checklist", "SKILL.md"),
    CHECKLIST_SKILL,
    "utf-8",
  );
  mkdirSync(join(tmpDir, "prompter", "references"), { recursive: true });
  writeFileSync(
    join(tmpDir, "prompter", "references", "guidelines.md"),
    GUIDELINES_REFERENCE,
    "utf-8",
  );
}

describe("real @deepseek-ai/dsh-system-prompt registry on the cordis boot", () => {
  const SESSION_ID = "session-6";

  async function bootPrompterRole() {
    writePrompterRoleFixture();
    return bootPromptFixture({ roleboxDir: tmpDir });
  }

  async function switchToPrompter(
    route: DshWebRouteLike,
    sessionId = SESSION_ID,
  ): Promise<void> {
    const switched = await invoke(
      route.handler,
      "POST",
      "/rolebox/roles/switch",
      JSON.stringify({ role: "prompter", session: sessionId }),
    );
    expect(switched.status).toBe(200);
  }

  it("mounts the real registry and registers the rolebox web routes", async () => {
    const { webServer, systemPrompt, fiber, disposer } = await bootPrompterRole();
    try {
      // The real registry is mounted and the plugin registered into it: the
      // systemPrompt service resolved on the ctx, and the /rolebox routes were
      // registered on the fake host web server (webRouteRegistered /
      // monitorRouteRegistered / logsRouteRegistered prove the probe found the
      // service). The role-switch surface and the monitor surface (/status,
      // /metrics) are composed into ONE prefix route — the real host webserver
      // rejects duplicate (kind, path) registrations — and the log view
      // registers its OWN `/rolebox/logs` prefix route beside it.
      expect(systemPrompt).toBeDefined();
      expect(disposer.stats.webRouteRegistered).toBe(true);
      expect(disposer.stats.monitorRouteRegistered).toBe(true);
      expect(disposer.stats.logsRouteRegistered).toBe(true);
      expect(webServer.routes).toHaveLength(2);
      const route = webServer.routes.find((r) => r.path === "/rolebox")!;
      expect(route.kind).toBe("prefix");
      expect(route.path).toBe("/rolebox");
    } finally {
      await fiber.dispose();
    }
  });

  it("injects the switched role's prompt + skills/references into the assembled prompt", async () => {
    const { webServer, systemPrompt, fiber } = await bootPrompterRole();
    try {
      const route = webServer.routes.find((r) => r.path === "/rolebox")!;
      // Assemble BEFORE any switch: no role active → the rolebox:role section
      // renders '' and renderPrompt drops it — base-agent prompt only.
      const before = renderPrompt(
        await systemPrompt.assemble({
          agent: { id: SESSION_ID },
          scope: {},
        } as never),
      );
      expect(before).not.toContain("You are the prompter for the real registry test.");
      expect(before).not.toContain("## Available skills");
      expect(before).not.toContain("## Available references");

      // Activate the role for the session via the switcher's /rolebox surface
      // (the route handler delegates to DshRoleSwitcher.activate; the session
      // rides in the request body — the `?session=` query is only read by the
      // GET/DELETE active handlers).
      await switchToPrompter(route);

      // Assemble with the REAL harness context shape ({ agent, scope } — the
      // adapter resolves the session from agent.id): the rendered prompt now
      // carries the active role's systemPrompt — its own prompt text plus the
      // `## Available skills` and `## Available references` sections the
      // resolver baked in from the role's skill + references dir.
      const assembly = await systemPrompt.assemble({
        agent: { id: SESSION_ID },
        scope: {},
      } as never);
      const rendered = renderPrompt(assembly);
      expect(rendered).toContain("You are the prompter for the real registry test.");
      expect(rendered).toContain("## Available skills");
      expect(rendered).toContain("- `checklist` — ");
      expect(rendered).toContain("## Available references");
      expect(rendered).toContain("- `guidelines` — ");

      // The contribution is a named, ordered section of the real assembly.
      const roleSection = assembly.sections.find((s) => s.name === "rolebox:role");
      expect(roleSection).toBeDefined();
      expect(roleSection!.text).toContain("You are the prompter for the real registry test.");
    } finally {
      await fiber.dispose();
    }
  });

  it("drops the active role's prompt from the assembly after clearing it", async () => {
    const { webServer, systemPrompt, fiber } = await bootPrompterRole();
    try {
      const route = webServer.routes.find((r) => r.path === "/rolebox")!;
      await switchToPrompter(route);
      const active = await systemPrompt.assemble({
        agent: { id: SESSION_ID },
        scope: {},
      } as never);
      expect(renderPrompt(active)).toContain("You are the prompter for the real registry test.");

      // Clear the active role for the session → the NEXT assembly drops the
      // rolebox section (its provider re-evaluates live and returns '').
      const cleared = await invoke(
        route.handler,
        "DELETE",
        `/rolebox/roles/active?session=${SESSION_ID}`,
      );
      expect(cleared.status).toBe(200);

      const after = renderPrompt(
        await systemPrompt.assemble({
          agent: { id: SESSION_ID },
          scope: {},
        } as never),
      );
      expect(after).not.toContain("You are the prompter for the real registry test.");
      expect(after).not.toContain("## Available skills");
      expect(after).not.toContain("## Available references");
    } finally {
      await fiber.dispose();
    }
  });

  it("re-registering the same adapter into the real registry is idempotent (one entry per name)", async () => {
    // A fresh Context mounting the SAME real rc.6 SystemPrompt service the
    // plugin mounts in bootPromptFixture (line 381), so the adapter's own
    // `rolebox:role` / `rolebox:context` names are free for a direct
    // double-register exercise against the real (duplicate-throwing) service.
    const ctx = new Context();
    const subagents = new FakeSubagentsService(ctx);
    await ctx.plugin(PersistedSessionDataService as never, {} as never);
    await ctx.plugin(SessionProjectionRegistry as never, {} as never);
    await ctx.plugin(SystemPrompt as never, {} as never);
    const systemPrompt = ctx.systemPrompt;

    const registrar = new DshAgentRegistrar({ subagents });
    await registrar.register([
      {
        id: "tester",
        name: "tester",
        description: "real-registry double-register fixture",
        systemPrompt: "You are tester.",
      },
    ]);
    const adapter = new DshSystemPromptAdapter({
      registrar,
      activeRole: createActiveRoleRef(),
      roleFunctionsMap: new Map(),
    });

    // The real registry THROWS on a duplicate name in the same layer, so the
    // second register() would throw unless the adapter disposed its prior
    // entries first. (Structural cast mirrors the plugin's
    // `probeSystemPrompt` shape check.)
    const registry = systemPrompt as unknown as DshSystemPromptRegistry;
    adapter.register(registry);
    expect(() => adapter.register(registry)).not.toThrow();

    // Exactly one contribution per name survives the re-register.
    const assembly = await systemPrompt.assemble({
      agent: { id: "s-register" },
      scope: {},
    } as never);
    expect(
      assembly.sections.filter((s) => s.name === "rolebox:role"),
    ).toHaveLength(1);
    expect(
      assembly.contexts.filter((c) => c.name === "rolebox:context"),
    ).toHaveLength(1);

    adapter.dispose();
  });
});
