/**
 * Antigravity platform adapters — barrel export.
 */

export {
  writeAntigravityPluginBundle,
  removeAntigravityPluginBundle,
  resolveAntigravityPackageRoot,
  buildAntigravityPluginManifest,
  buildAntigravityMcpConfig,
  buildAntigravityHooksConfig,
  buildAntigravityPluginRules,
  formatHookCommand,
  quoteHookArg,
} from "./installation/plugin-bundle.ts";
export type {
  AntigravityPluginBundleOptions,
  AntigravityPluginBundlePaths,
} from "./installation/plugin-bundle.ts";

export {
  ANTIGRAVITY_AGENT_MODEL_TIERS,
  ANTIGRAVITY_NATIVE_TOOLS,
  antigravityAgentName,
  mapAntigravityModelTier,
  mapAntigravityNativeTools,
  collectAntigravityAgentDescriptors,
  renderAntigravityAgent,
  removeAntigravityAgentForRole,
  syncAntigravityAgents,
} from "./installation/agents.ts";
export type {
  AntigravityNativeTool,
  AntigravityAgentDescriptor,
  AntigravityAgentMappings,
  RemoveAntigravityAgentResult,
  SyncAntigravityAgentsOptions,
  SyncAntigravityAgentsResult,
} from "./installation/agents.ts";

export {
  syncAntigravityTarget,
  antigravityEntryWarnings,
} from "./installation/sync.ts";
export type { SyncAntigravityTargetOptions } from "./installation/sync.ts";
export { cleanupAntigravityRole } from "./installation/cleanup.ts";

export {
  antigravityConfigToolAllowed,
  antigravityRoleToolAllowed,
  normalizeAntigravityToolName,
  isAntigravityNativeToolName,
  isRoleboxMcpServerName,
  hasAntigravityMcpPrefix,
} from "./tool-policy.ts";

export { AntigravitySessionStateStore } from "./hooks/state.ts";
export type {
  AntigravitySessionState,
  AntigravitySessionStoreOptions,
  AntigravityWorkerGraphBinding,
  AntigravityConfirmedWorker,
  AntigravityWorkerTerminal,
  WorkerLaunchInspection,
  ConsumeWorkerLaunchResult,
  ConsumePendingToolCallOptions,
} from "./hooks/state.ts";

export {
  handleAntigravityHook,
  buildRoleActivationMessage,
  formatWorkerLaunchMarker,
} from "./hooks/handler.ts";
export type {
  AntigravityHookInput,
  AntigravityHookOutput,
  AntigravityHookToolCall,
  AntigravityInjectStep,
  AntigravityHookHandlerOptions,
} from "./hooks/handler.ts";

export { AntigravityConversationClient } from "./conversation-client.ts";
export type {
  AntigravityRunState,
  AntigravityConversation,
  AntigravityConversationMetadata,
  AntigravityConversationAnnotations,
  AntigravityConversationState,
  CreateConversationRequest,
  ListConversationsRequest,
  ListConversationsResponse,
  FetchLike,
  AntigravityConversationClientOptions,
} from "./conversation-client.ts";

export {
  resolveAntigravityTranscriptPath,
  readAntigravityTranscript,
} from "./transcript.ts";
export type { TranscriptReadOptions } from "./transcript.ts";

export { AntigravitySessionAdapter } from "./session.ts";
export type { AntigravitySessionOptions } from "./session.ts";

export { AntigravityGraphHost } from "./graph/graph-host.ts";
export type {
  AntigravityGraphHostOptions,
  AntigravitySubagentDispatch,
  AntigravityDefineSubagentSpec,
  AntigravityInvokeSubagentSpec,
  AntigravitySubagentModel,
  AntigravityUnrecoverableDispatch,
} from "./graph/graph-host.ts";

export { createAntigravityRoleTools } from "./role-tools.ts";

export { createAntigravityRuntime } from "./runtime.ts";
export type { AntigravityRuntimeOptions } from "./runtime.ts";
