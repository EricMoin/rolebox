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
import { registerToolSchema, registerDeprecatedTool } from "../../../hooks/tool-before.ts";
import type { DispatchManager } from "../../../dispatch/core/manager.ts";
import type { ISessionClient } from "../../ports/session-client.ts";

// ── Shared tool assembly ────────────────────────────────────────────────────

import { buildCanonicalTools } from "../../tool-assembly.ts";
import { piCapabilities } from "../../capabilities.ts";

// ── Logger ──────────────────────────────────────────────────────────────────

import { createSubLogger } from "../../../logger.ts";
import type { ResolvedRole } from "../../../types.ts";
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
  /** Pi-compiled tools stored after init() for getHandlers(). */
  private _compiledTools: Record<string, unknown> = {};
  private _canonicalTools: Record<string, CanonicalToolDef> = {};

  getCanonicalTools(): Readonly<Record<string, CanonicalToolDef>> {
    return this._canonicalTools;
  }

  constructor(
    pi: PiServiceStackHost,
    resolvedRoles: ResolvedRole[],
    sessionDir?: string,
    dispatchTools?: Record<string, CanonicalToolDef>,
    loopTools?: Record<string, CanonicalToolDef>,
    taskTools?: Record<string, CanonicalToolDef>,
    extraTools?: Record<string, CanonicalToolDef>,
    dispatchManager?: DispatchManager,
    _graphNotifyClient?: ISessionClient,
    _stateDir: string = process.cwd(),
    interceptorHooks?: ToolInterceptorHooks,
    outcomeGraphTools?: Record<string, CanonicalToolDef>,
    memoryRoleFor?: (sessionID: string) => string | null | undefined,
  ) {
    this._pi = pi;
    this._resolvedRoles = resolvedRoles;
    this._toolFactory = new PiToolFactory(interceptorHooks, memoryRoleFor);
    this._sessionAdapter = new PiSessionAdapter(sessionDir);
    this._dispatchTools = dispatchTools;
    this._loopTools = loopTools;
    this._taskTools = taskTools;
    this._extraTools = extraTools;
    this._dispatchManager = dispatchManager;
    this._outcomeGraphTools = outcomeGraphTools;
    this._roleFor = memoryRoleFor;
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
      getEffectiveAgent: sessionID => this._roleFor?.(sessionID ?? "") ?? undefined,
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

    // 4. Store compiled tools for getHandlers() (IHookProvider compliance)
    this._compiledTools = compiled;

    // 5. Register each tool with pi.registerTool()
    let registeredCount = 0;
    const registerTool = this._pi.registerTool;
    for (const [name, toolDef] of Object.entries(compiled)) {
      if (typeof registerTool === "function") {
        if (typeof toolDef !== "object" || toolDef === null) {
          log.warn("compiled tool is not an object — cannot register tool", { name });
          continue;
        }
        registerTool.call(this._pi, toolDef);
        registeredCount++;
      } else {
        log.warn("pi.registerTool is not a function — cannot register tool", { name });
      }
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
