/**
 * Spawn delegation errors raised by a registered DSH subagent provider's
 * `start()`.
 *
 * @module
 */

/**
 * Thrown by a registered provider's `start()` when neither an `onSpawn`
 * delegate is wired nor a host provider named by `spawnProviderName` is
 * registered. Registration/sync/list are unaffected — only actual spawning
 * fails, with a clear message naming the agent, the missing host provider, and
 * the currently registered provider names.
 */
export class DshSpawnNotWiredError extends Error {
  /** The agent id whose provider attempted to spawn. */
  readonly agentId: string;
  /** The host provider name delegation targeted (see `spawnProviderName`). */
  readonly hostName: string;

  constructor(agentId: string, hostName: string, registered: string[]) {
    const names = registered.length > 0 ? registered.join(", ") : "<none>";
    super(
      `dsh subagent spawn is not wired for '${agentId}': no host provider named '${hostName}' is registered in ctx.subagents (registered: ${names}). Pass an \`onSpawn\` delegate to DshAgentRegistrar, or set \`spawnProviderName\` to a registered provider name (default 'spawn').`,
    );
    this.name = "DshSpawnNotWiredError";
    this.agentId = agentId;
    this.hostName = hostName;
  }
}

/**
 * Thrown by a registered provider's `start()` when the configured
 * `spawnProviderName` collides with one of this registrar's own registered
 * agent ids. Delegating to that host provider would re-enter this same
 * `start()` (the provider is registered under the agent id), so the registrar
 * refuses before delegating rather than recursing.
 */
export class DshSpawnRecursionError extends Error {
  /** The agent id whose provider attempted to spawn. */
  readonly agentId: string;
  /** The colliding host provider name (also a registered agent id). */
  readonly hostName: string;

  constructor(agentId: string, hostName: string) {
    super(
      `dsh subagent spawn recursion refused for '${agentId}': the configured host provider name '${hostName}' collides with a rolebox agent id registered by this DshAgentRegistrar. Set \`spawnProviderName\` to a non-agent host provider (default 'spawn'), or pass an \`onSpawn\` delegate.`,
    );
    this.name = "DshSpawnRecursionError";
    this.agentId = agentId;
    this.hostName = hostName;
  }
}
