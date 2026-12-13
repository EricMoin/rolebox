import type { ResolvedRole, ResolvedFunction } from "../types.ts";
import type { PluginCoreLike } from "./service.ts";
import type { EventBus } from "./event-bus.ts";
import type { PlatformCapabilities } from "../platform/capabilities.ts";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { IAgentRegistrar } from "../platform/ports/agent-registrar.ts";
import type { CanonicalEvent, CanonicalToolDef } from "../platform/types.ts";
import type { StartupHealth } from "../recovery/startup-check.ts";

/**
 * Context passed to every PluginService's init() method.
 * Carries everything a service needs to initialize, plus a reference
 * to the PluginCore itself for inter-service lookups.
 */
export interface PluginContext {
  /** Platform-agnostic session client adapter. */
  session: ISessionClient;
  /** All resolved roles. */
  resolvedRoles: ResolvedRole[];
  /** Map of roleId → resolved functions (shared with the resolver registry). */
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
  /** The working directory as passed in (un-normalized), used for map keys. */
  rawDirectory: string;
  /** The working directory (normalized via realpath), used for file/state paths. */
  directory: string;
  /** Reference to the PluginCore for inter-service access. */
  core: PluginCoreLike;
  /** The plugin's event bus for inter-service pub/sub. */
  bus: EventBus;
  /** Rolebox role directory path (for hot-reload re-discovery). */
  roleboxDir?: string;
  /** Global skills directory path (for hot-reload skill sync). */
  globalSkillsDir?: string;
  /** OpenCode config directory path (for resolver context). */
  configDir?: string;
  /** Builtin functions directory path (for resolver context). */
  builtinDir?: string;
  /**
   * The declared-graph tool face the owning host assembled from its own
   * outcome capability layer. Absent means the host has no such layer, so no
   * `graph_*` tool is registered (see `buildCanonicalTools` in platform/tool-assembly.ts).
   */
  outcomeGraphTools?: Record<string, CanonicalToolDef>;
  isGraphWorker?: (sessionID: string) => boolean;
  /**
   * The host's native→canonical event translation, supplied by the host entry
   * that owns the platform's event vocabulary. Forwarded to the hook service,
   * which calls it for every raw host event. Absent means this host has no
   * event stream, so the hook service logs once and skips event handling
   * instead of inventing an event.
   */
  normalizeEvent?: (raw: unknown) => CanonicalEvent;
  /**
   * Platform agent registrar supplied by the host entry, which owns the
   * platform's registration mechanics. Absent means this host has no registrar
   * and agent-file sync is skipped (see HotReloadService).
   */
  agentRegistrar?: IAgentRegistrar;
  /** Health result of the process-startup state check run by PluginCore. */
  startupHealth?: StartupHealth;
  /** Platform capabilities for feature detection and graceful degradation.
   * Always present: the composition layer resolves the entry's explicit
   * declaration (or its platformId) BEFORE constructing the context, so an
   * undeclared host degrades to the minimal set instead of silently
   * claiming full opencode support. */
  capabilities: PlatformCapabilities;
}
