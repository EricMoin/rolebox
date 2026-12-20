import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import type { EventBus } from "../event-bus.ts";
import type { CanonicalEvent, CanonicalToolDef } from "../../platform/types.ts";
import { functionRuntime } from "../../function/runtime-state.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import { createSubLogger } from "../../logger.ts";
import { hookState } from "../../hooks/state.ts";
import type { HookDeps } from "../../hooks/deps.ts";
import { handleEvent } from "../../hooks/event-handler.ts";
import { handleChatMessage } from "../../hooks/chat-message.ts";
import { handleToolAfter } from "../../hooks/tool-after.ts";
import { handleToolBefore } from "../../hooks/tool-before.ts";
import { handleSystemTransform } from "../../hooks/system-transform.ts";
import { handleCompacting } from "../../hooks/compaction.ts";
import { CustomHookRegistry } from "../../hooks/custom/registry.ts";
import { MemoryStore } from "../../memory/store.ts";
import type { DispatchService } from "./dispatch-service.ts";
import type { RecoveryService } from "./recovery-service.ts";
import type { ExtensionService } from "./extension-service.ts";
import type { ToolService } from "./tool-service.ts";
import { optionalDispatchManager, optionalLoopManager } from "./dependency-access.ts";

const log = createSubLogger(SERVICE_NAMES.hook);

export class HookService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.hook;
  readonly dependencies: readonly ServiceName[] = [
    SERVICE_NAMES.dispatch,
    SERVICE_NAMES.loop,
    SERVICE_NAMES.notification,
    SERVICE_NAMES.recovery,
    SERVICE_NAMES.extension,
    SERVICE_NAMES.tool,
  ];

  private customHookRegistry?: CustomHookRegistry;
  private deps?: HookDeps;
  /** The context of the last init(), read by the event handler (normalizer). */
  private ctx?: PluginContext;
  /** True after dispose(), until a later init() starts a fresh generation. */
  private disposed = false;
  /** One-time warning flag for a host that supplied no event normalizer. */
  private warnedMissingNormalizer = false;
  /**
   * Stable reference wrapper returned to opencode. On hot-reload, init()
   * replaces the methods in-place so the external reference stays valid.
   */
  private handlersWrapper: Record<string, unknown> = {};
  /** Lazily opened memory summary connection; closed on dispose. */
  private memoryStore?: MemoryStore;
  /** Non-empty when this generation initialized without dispatch/loop. */
  private degradedDetail?: string;
  /**
   * roleAutoActivateMap / roleLockedMap entries owned by this service
   * generation. Re-init/dispose remove only values this service wrote and
   * still owns, so another PluginCore's entries for other roles survive.
   */
  private ownedAutoActivate = new Map<string, string[]>();
  private ownedLocked = new Map<string, boolean>();

  async init(ctx: PluginContext): Promise<void> {
    const { resolvedRoles, roleFunctionsMap, directory } = ctx;
    const dir = directory;

    // Start a fresh generation; never inherit the previous generation's
    // registry, memory connection, handlers or degraded verdict.
    await this.dispose();
    this.disposed = false;
    this.ctx = ctx;
    this.degradedDetail = undefined;

    if (dir) {
      functionRuntime.setStoreDirectory(dir);
      sessionSignalLedger.setStoreDirectory(dir);
    }
    functionRuntime.recover();
    sessionSignalLedger.recover();
    this.syncRoleMaps(resolvedRoles);

    const dispatchService = ctx.core.getService<DispatchService>(SERVICE_NAMES.dispatch);
    const recoveryService = ctx.core.getService<RecoveryService>(SERVICE_NAMES.recovery);
    const extensionService = ctx.core.getService<ExtensionService>(SERVICE_NAMES.extension);
    const toolService = ctx.core.getService<ToolService>(SERVICE_NAMES.tool);
    const tools = toolService?.getTools() ?? {};

    const dispatchManager = optionalDispatchManager(ctx.core);
    const loopManager = optionalLoopManager(ctx.core);

    if (!dispatchManager || !loopManager) {
      // Degraded host: dispatch/loop internals are unavailable. Assemble the
      // reduced hook surface that does not require them (tool schema
      // validation, event bus forwarding, compaction) instead of throwing and
      // taking the whole hook registration down.
      this.degradedDetail = !dispatchManager
        ? "dispatch service unavailable — hook event/chat pipeline reduced"
        : "loop service unavailable — hook event/chat pipeline reduced";
      log.warn("HookService running with reduced hook surface", { detail: this.degradedDetail });
      this.installHandlers(this.buildDegradedHandlers(tools, ctx.bus));
      return;
    }

    // --- Custom Hook Registry ---
    this.customHookRegistry = new CustomHookRegistry();
    this.customHookRegistry.setDeps({
      pendingCorrections: hookState.pendingCorrections,
      functionRuntime,
      dispatchManager,
    });

    for (const role of resolvedRoles) {
      const hookConfigs = role.config.hooks?.custom;
      if (hookConfigs && hookConfigs.length > 0) {
        for (const hook of hookConfigs) {
          await this.customHookRegistry.register(hook, dir);
          log.debug("Registered custom hook for role", { role: role.id, hook: hook.name });
        }
      }
    }

    // --- Assemble HookDeps ---
    const roleMap = new Map(resolvedRoles.map((r) => [r.id, r]));

    const deps: HookDeps = {
      session: ctx.session,
      roleFunctionsMap,
      roleMap,
      isGraphWorker: ctx.isGraphWorker,
      dir,
      dispatchManager,
      loopManager,
      customHooks: this.customHookRegistry,
      recoveryEngine: recoveryService?.getRecoveryEngine(),
      builtInHooks: recoveryService?.getBuiltInHookRegistry(),
      // Notifications are delivered exactly once through the EventBus
      // subscriptions in NotificationService. Direct-mode hosts without a bus
      // (Pi) inject their own manager themselves.
      extensionRegistry: extensionService?.getExtensionRegistry(),
      builtinConfig: recoveryService?.getBuiltinConfig(),
      memoryStoreProvider: () => {
        if (this.memoryStore === undefined) {
          this.memoryStore = MemoryStore.open(dir);
        }
        return this.memoryStore;
      },
      // Resolved subagent registry retained for host adapters that assemble
      // it; the turn-end pipeline no longer consumes it.
      resolvedSubagents: dispatchService?.getResolvedSubagents?.() ?? undefined,
    };
    this.deps = deps;
    log.debug("HookDeps assembled", { tools: Object.keys(tools).length });

    // --- Build handlers ---
    this.installHandlers(this.buildHandlers(tools, ctx.bus, deps));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const registry = this.customHookRegistry;
    this.customHookRegistry = undefined;
    try { await registry?.dispose(); } catch { /* best effort */ }
    const store = this.memoryStore;
    this.memoryStore = undefined;
    try { store?.close(); } catch { /* best effort */ }
    this.deps = undefined;
    this.ctx = undefined;
    this.degradedDetail = undefined;
    this.clearOwnedRoleMaps();
    for (const key of Object.keys(this.handlersWrapper)) {
      delete this.handlersWrapper[key];
    }
  }

  getHandlers(): Record<string, unknown> {
    return this.handlersWrapper;
  }

  /**
   * Extract the session id from a canonical event's properties bag, following
   * the opencode SDK property shapes: direct `sessionID` / `sessionId`, then
   * the `info` object's `sessionID` / `sessionId` / `id`.
   */
  private static extractEventSessionId(
    props: Record<string, unknown> | undefined,
  ): string | undefined {
    if (typeof props?.sessionID === "string") return props.sessionID;
    if (typeof props?.sessionId === "string") return props.sessionId;
    const info = props?.info as Record<string, unknown> | undefined;
    if (typeof info?.sessionID === "string") return info.sessionID;
    if (typeof info?.sessionId === "string") return info.sessionId;
    if (typeof info?.id === "string") return info.id;
    return undefined;
  }

  private syncRoleMaps(resolvedRoles: PluginContext["resolvedRoles"]): void {
    this.clearOwnedRoleMaps();
    for (const resolved of resolvedRoles) {
      if (resolved.config.auto_activate?.length) {
        const autoActivate = resolved.config.auto_activate;
        hookState.roleAutoActivateMap.set(resolved.id, autoActivate);
        this.ownedAutoActivate.set(resolved.id, autoActivate);
      }
      if (resolved.locked !== undefined) {
        hookState.roleLockedMap.set(resolved.id, resolved.locked);
        this.ownedLocked.set(resolved.id, resolved.locked);
      }
    }
  }

  private clearOwnedRoleMaps(): void {
    for (const [id, previous] of this.ownedAutoActivate) {
      if (hookState.roleAutoActivateMap.get(id) === previous) {
        hookState.roleAutoActivateMap.delete(id);
      }
    }
    for (const [id, previous] of this.ownedLocked) {
      if (hookState.roleLockedMap.get(id) === previous) {
        hookState.roleLockedMap.delete(id);
      }
    }
    this.ownedAutoActivate.clear();
    this.ownedLocked.clear();
  }

  private installHandlers(handlers: Record<string, unknown>): void {
    for (const key of Object.keys(this.handlersWrapper)) {
      delete this.handlersWrapper[key];
    }
    for (const [key, value] of Object.entries(handlers)) {
      this.handlersWrapper[key] = value;
    }
  }

  private normalizeEventInput(raw: unknown): CanonicalEvent | undefined {
    // A caught handler reference can outlive dispose(): the process-level
    // shutdown coordinator disposes the core (and clears this.ctx) while a
    // host event relay may still deliver a late event. After disposal the
    // handler is a silent no-op, not a missing-normalizer warning.
    if (this.disposed) return undefined;
    // The host owns the native→canonical event vocabulary and supplies it
    // through the context. Without it there is no truthful translation, so
    // skip the event instead of inventing one; one warning is enough for the
    // whole stream.
    const normalize = this.ctx?.normalizeEvent;
    if (!normalize) {
      if (!this.warnedMissingNormalizer) {
        this.warnedMissingNormalizer = true;
        log.warn("Host supplied no event normalizer — skipping hook event handling");
      }
      return undefined;
    }
    return normalize(raw);
  }

  private static async emitCanonicalEvent(bus: EventBus, canonical: CanonicalEvent): Promise<void> {
    const props = canonical.properties as Record<string, unknown> | undefined;
    const sessionID = HookService.extractEventSessionId(props);
    const agent = typeof props?.agent === "string" ? props.agent : undefined;
    if (sessionID) {
      await bus.emit(`event:${canonical.type}`, { sessionID, agent, properties: props });
    }
  }

  private buildDegradedHandlers(tools: Record<string, CanonicalToolDef>, bus: EventBus): Record<string, unknown> {
    return {
      tool: tools,
      event: async (input: { event: unknown }) => {
        const canonical = this.normalizeEventInput(input.event);
        if (!canonical) return;
        await HookService.emitCanonicalEvent(bus, canonical);
      },
      "chat.message": async (input: { agent?: string; sessionID: string }) => {
        await bus.emit("hook:chat.message", { sessionID: input.sessionID, agent: input.agent });
      },
      "tool.execute.after": async () => {},
      "tool.execute.before": async (
        input: { tool: string; sessionID: string; callID: string },
        output: { args: unknown },
      ) => {
        await handleToolBefore(input, output, hookState, undefined);
        await bus.emit("hook:tool.execute.before", {
          tool: input.tool,
          sessionID: input.sessionID,
          callID: input.callID,
          args: output.args,
        });
      },
      "experimental.chat.system.transform": async () => {},
      "experimental.session.compacting": async (
        input: { sessionID: string },
        output: { context: string[]; prompt?: string },
      ) => {
        await handleCompacting(input, output, this.ctx?.directory ?? "");
      },
      dispose: async () => {
        await this.dispose();
      },
    };
  }

  private buildHandlers(tools: Record<string, CanonicalToolDef>, bus: EventBus, deps: HookDeps) {
    const handlers = {
      tool: tools,
      event: async (input: { event: unknown }) => {
        const canonical = this.normalizeEventInput(input.event);
        if (!canonical) return;
        await handleEvent(canonical, hookState, deps);
        await HookService.emitCanonicalEvent(bus, canonical);
      },
      "chat.message": async (
        input: { agent?: string; sessionID: string },
        output: { parts: Array<{ type: string; text?: string }> },
      ) => {
        await handleChatMessage(input, output, hookState, deps);
        await bus.emit("hook:chat.message", { sessionID: input.sessionID, agent: input.agent });
      },
      "tool.execute.after": async (
        input: { sessionID?: string; tool?: string; args?: unknown },
        output: unknown,
      ) => {
        await handleToolAfter(input, output, hookState, deps);
      },
      "tool.execute.before": async (
        input: { tool: string; sessionID: string; callID: string },
        output: { args: unknown },
      ) => {
        await handleToolBefore(input, output, hookState, deps);
        await bus.emit("hook:tool.execute.before", { tool: input.tool, sessionID: input.sessionID, callID: input.callID, args: output.args });
      },
      "experimental.chat.system.transform": async (
        input: { sessionID?: string; agent?: string },
        output: { system: string[] },
      ) => {
        await handleSystemTransform({ sessionID: input.sessionID, agent: input.agent }, output, hookState, deps);
      },
      "experimental.session.compacting": async (
        input: { sessionID: string },
        output: { context: string[]; prompt?: string },
      ) => {
        await handleCompacting(input, output, deps.dir);
      },
      dispose: async () => {
        await this.dispose();
      },
    };
    return handlers;
  }

  health(): ServiceHealth {
    // opencode drives this service only through the stable handlers wrapper
    // (getHandlers()), so an empty wrapper means the whole hook surface is inert.
    if (Object.keys(this.handlersWrapper).length === 0) {
      return { status: "unhealthy", detail: "hook handlers not assembled" };
    }
    if (this.degradedDetail) {
      return { status: "degraded", detail: this.degradedDetail };
    }
    return { status: "healthy" };
  }
}
