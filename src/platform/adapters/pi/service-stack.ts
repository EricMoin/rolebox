/**
 * PiLightweightServiceStack — Minimal PluginCore-equivalent service stack
 * for the Pi (plugin) platform.
 *
 * Pi cannot run the full PluginCore because PluginCore depends on the
 * `@opencode-ai/plugin` SDK's client object. This stack provides a
 * lightweight replacement that:
 *
 *   1. Initializes PiSessionAdapter for filesystem-backed session reading
 *   2. Constructs all standalone tools (hashline, memory, web, signal, etc.)
 *   3. Constructs session tools backed by PiSessionAdapter
 *   4. Constructs asset/metadata tools from resolved roles
 *   5. Compiles all tools into Pi's native format via PiToolFactory
 *   6. Registers them with pi.registerTool()
 *
 * Dispatch/loop tools are omitted entirely when no real override is supplied.
 *
 * Must NOT import from @opencode-ai/plugin.
 *
 * @module
 */

import type { IHookProvider } from "../../ports/hook-provider.ts";
import { PiToolFactory } from "./tools/tool-factory.ts";
import type { ToolInterceptorHooks } from "./tools/tool-interceptor.ts";
import { PiSessionAdapter } from "./session/session.ts";
import { z } from "zod";
import { clearToolSchemas, registerToolSchema, registerDeprecatedTool } from "../../../hooks/tool-before.ts";
import type { DispatchManager } from "../../../dispatch/core/manager.ts";

// ── Shared tool assembly ────────────────────────────────────────────────────

import { buildCanonicalTools } from "../../tool-assembly.ts";
import { piCapabilities } from "../../capabilities.ts";

// ── Logger ──────────────────────────────────────────────────────────────────

import { createSubLogger } from "../../../logger.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../types.ts";
import type { CanonicalToolDef } from "../../types.ts";

const log = createSubLogger("pi-service-stack");

/**
 * Tool registry shape before compilation (also used for constructor overrides).
 */
type ToolRegistry = Record<string, CanonicalToolDef>;

/**
 * Minimal Pi ExtensionAPI surface consumed by the stack: registerTool. The
 * method parameter is deliberately `object` so a full `PiExtensionApi` (whose
 * generic registerTool accepts ToolDefinition) is structurally assignable while
 * compiled tool objects stay opaque at this boundary.
 */
export interface PiServiceStackHost {
  registerTool?(tool: object): void;
}

/**
 * Named construction options for {@link PiLightweightServiceStack}. Replaces
 * the former positional parameter list, including the two unconsumed
 * graph-notify-client / engine-state parameters that were previously threaded
 * by the entry but never read.
 */
export interface PiLightweightServiceStackOptions {
  /** Minimal Pi extension host exposing registerTool. */
  pi: PiServiceStackHost;
  /** Resolved roles whose functions/assets tools are assembled. */
  resolvedRoles: ResolvedRole[];
  /** Optional Pi session root override (passed to PiSessionAdapter). */
  sessionDir?: string | (() => string | undefined);
  /** Real dispatch tools merged into the canonical surface when non-empty. */
  dispatchTools?: Record<string, CanonicalToolDef>;
  /** Loop tool overrides merged when non-empty. */
  loopTools?: Record<string, CanonicalToolDef>;
  /** Restored legacy task_* tool overrides merged when non-empty. */
  taskTools?: Record<string, CanonicalToolDef>;
  /** Platform-extra tool overrides merged when non-empty. */
  extraTools?: Record<string, CanonicalToolDef>;
  /** Durable team tool surface supplied only by a live team runtime. */
  teamTools?: Record<string, CanonicalToolDef>;
  /** Live dispatch manager threaded into buildCanonicalTools. */
  dispatchManager?: DispatchManager;
  /** Hook wiring for the Pi tool-execution interceptor. */
  interceptorHooks?: ToolInterceptorHooks;
  /**
   * The OUTCOME run path's tool face, built by the Pi entry from its own host
   * capability layer (`OutcomeHost` + `createOutcomeGraphTools`).
   */
  outcomeGraphTools?: Record<string, CanonicalToolDef>;
  /** Per-session memory role lookup (memory tools + effective agent). */
  memoryRoleFor?: (sessionID: string) => string | null | undefined;
  /** Whether a session is a dispatched graph worker (worker-scoped role visibility). */
  isWorkerSession?: (sessionID?: string) => boolean;
  /** Explicit shared role→functions map for tool assembly. */
  roleFunctionsMap?: ReadonlyMap<string, ResolvedFunction[]>;
}

// ── Service Stack ───────────────────────────────────────────────────────────

/**
 * Lightweight service stack for the Pi platform.
 *
 * Orchestrates the creation, compilation, and registration of all rolebox
 * tools with the Pi extension API. Does not use PluginCore or any
 * @opencode-ai/plugin imports.
 */
export class PiLightweightServiceStack implements IHookProvider {
  private _toolFactory: PiToolFactory;
  private _sessionAdapter: PiSessionAdapter;
  private _resolvedRoles: ResolvedRole[];
  private _pi: PiServiceStackHost;
  private _dispatchTools?: Record<string, CanonicalToolDef>;
  private _loopTools?: Record<string, CanonicalToolDef>;
  private _taskTools?: Record<string, CanonicalToolDef>;
  private _extraTools?: Record<string, CanonicalToolDef>;
  private _teamTools?: Record<string, CanonicalToolDef>;
  private _dispatchManager?: DispatchManager;
  /**
   * The OUTCOME run path's tool face, built by the Pi entry from its own host
   * capability layer (`OutcomeHost` + `createOutcomeGraphTools`) and threaded
   * into `buildCanonicalTools` via the `outcomeGraphTools` option. Absent →
   * no graph tools are registered (a platform without the host layer has no
   * runnable graph path).
   */
  private _outcomeGraphTools?: Record<string, CanonicalToolDef>;
  private _roleFor?: (sessionID: string) => string | null | undefined;
  private _isWorkerSession?: (sessionID?: string) => boolean;
  private _roleFunctionsMap?: ReadonlyMap<string, ResolvedFunction[]>;
  /** Pi-compiled tools stored after init() for getHandlers(). */
  private _compiledTools: Record<string, unknown> = {};
  private _canonicalTools: Record<string, CanonicalToolDef> = {};

  getCanonicalTools(): Readonly<Record<string, CanonicalToolDef>> {
    return this._canonicalTools;
  }

  constructor(options: PiLightweightServiceStackOptions) {
    this._pi = options.pi;
    this._resolvedRoles = options.resolvedRoles;
    this._toolFactory = new PiToolFactory(options.interceptorHooks, options.memoryRoleFor);
    this._sessionAdapter = new PiSessionAdapter(options.sessionDir);
    this._dispatchTools = options.dispatchTools;
    this._loopTools = options.loopTools;
    this._taskTools = options.taskTools;
    this._extraTools = options.extraTools;
    this._teamTools = options.teamTools;
    this._dispatchManager = options.dispatchManager;
    this._outcomeGraphTools = options.outcomeGraphTools;
    this._roleFor = options.memoryRoleFor;
    this._isWorkerSession = options.isWorkerSession;
    this._roleFunctionsMap = options.roleFunctionsMap;
  }

  /** The PiSessionAdapter instance for external access. */
  get sessionAdapter(): PiSessionAdapter {
    return this._sessionAdapter;
  }

  /** The PiToolFactory instance for external access. */
  get toolFactory(): PiToolFactory {
    return this._toolFactory;
  }

  /**
   * The OUTCOME run path's tool face this stack registers, or `undefined` when
   * the Pi entry did not supply one (no host capability layer → no graph path).
   */
  getOutcomeGraphTools(): Record<string, CanonicalToolDef> | undefined {
    return this._outcomeGraphTools;
  }

  /**
   * Initialize the service stack: build all tools, compile them to Pi's
   * native format, and register each with pi.registerTool().
   *
   * Returns the count of registered tools.
   */
  async init(): Promise<number> {
    // 1. Build the dispatch tools override: use external dispatch tools when
    //    provided (from the real dispatch system). dispatch_* tools are
    //    graph-superseded: when no real dispatch tools are provided, register
    //    NOTHING — no stub tools. Registering stubs would still expose the
    //    dispatch_* names to the model, inviting bare dispatch calls that
    //    bypass the graph engine.
    const dispatchToolsOverride: ToolRegistry | undefined = this._dispatchTools && Object.keys(this._dispatchTools).length > 0
      ? this._dispatchTools
      : undefined;

    // 2. Assemble all tools via the shared canonical builder
    const allTools = buildCanonicalTools({
      resolvedRoles: this._resolvedRoles,
      ...(this._roleFunctionsMap === undefined ? {} : { roleFunctionsMap: this._roleFunctionsMap }),
      getEffectiveAgent: sessionID => this._roleFor?.(sessionID ?? "") ?? undefined,
      ...(this._isWorkerSession === undefined ? {} : { isWorkerSession: this._isWorkerSession }),
      sessionClient: this._sessionAdapter,
      directory: process.cwd(),
      capabilities: piCapabilities(),
      dispatchManager: this._dispatchManager,
      // The OUTCOME run path's tool face, built by the Pi entry from its host
      // capability layer. Absent → no graph tools are registered: Pi without
      // the host layer has no runnable graph path, and the legacy construction
      // entries are deliberately not assembled.
      ...(this._outcomeGraphTools === undefined
        ? {}
        : { outcomeGraphTools: this._outcomeGraphTools }),
      dispatchToolsOverride,
      loopToolsOverride: this._loopTools && Object.keys(this._loopTools).length > 0
        ? this._loopTools
        : undefined,
      // Restored legacy task_* surface. Merged additive with the same
      // `.length > 0` degradation guard: real task_* tools when provided,
      // omitted entirely otherwise (as are dispatch/loop when absent).
      taskToolsOverride: this._taskTools && Object.keys(this._taskTools).length > 0
        ? this._taskTools
        : undefined,
      // Platform-extra tools (opencode-only surface adapted for Pi, e.g.
      // function_graph, skill_compose, context_assemble).
      // Same `.length > 0` degradation guard as the other overrides: an empty
      // record registers nothing rather than overriding the shared surface.
      extraTools: this._extraTools && Object.keys(this._extraTools).length > 0
        ? this._extraTools
        : undefined,
      teamTools: this._teamTools && Object.keys(this._teamTools).length > 0
        ? this._teamTools
        : undefined,
    });

    // 2.5 Register tool schemas + deprecation markers into the shared hook
    // registries (mirrors tool-service.ts:109-112). The S9 interceptor
    // (inside PiToolFactory.execute) reads these to run strict zod
    // validation and deprecated-tool warnings on every Pi tool invocation.
    for (const [name, def] of Object.entries(allTools)) {
      registerToolSchema(name, (def as { args: z.ZodRawShape }).args);
      if (def.deprecated) {
        const message =
          typeof def.deprecated === "object" ? def.deprecated.message : undefined;
        registerDeprecatedTool(name, message);
      }
    }

    // 3. Compile all tools to Pi's native format
    const compiled = this._toolFactory.compileAll(allTools);
    this._canonicalTools = allTools;
    this._compiledTools = compiled;

    // 4/5. Register each tool with pi.registerTool(). A registration failure
    // rolls back the in-memory tool maps and the shared schema registries so
    // a failed init cannot leave a half-populated stack behind.
    const registerTool = this._pi.registerTool;
    if (typeof registerTool !== "function") {
      log.warn("pi.registerTool is not a function — cannot register tools");
      return 0;
    }
    let registeredCount = 0;
    try {
      for (const [name, toolDef] of Object.entries(compiled)) {
        if (typeof toolDef !== "object" || toolDef === null) {
          log.warn("compiled tool is not an object — cannot register tool", { name });
          continue;
        }
        registerTool.call(this._pi, toolDef);
        registeredCount++;
      }
    } catch (error) {
      this._canonicalTools = {};
      this._compiledTools = {};
      clearToolSchemas();
      throw error;
    }

    log.info("Tool registration complete", { registeredCount, total: Object.keys(allTools).length });
    return registeredCount;
  }

  /**
   * Return the assembled hook handlers.
   *
   * Implements IHookProvider.getHandlers(). Returns a handler map whose
   * `tool` key carries the Pi-compiled tool definitions. Because Pi does
   * not consume hooks through the same opencode handler pattern, only
   * the `tool` key is populated. Additional keys (`event`, `config`, etc.)
   * would be populated if Pi ever adopts the PluginCore pipeline.
   */
  getHandlers(): Record<string, unknown> {
    return {
      tool: this._compiledTools,
    };
  }
}
