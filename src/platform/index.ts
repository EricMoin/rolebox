/**
 * Platform abstraction layer — public API.
 *
 * This barrel exports all types, interfaces, and utilities needed by
 * consumers building against the rolebox platform abstraction.
 *
 * Internal consumers import this barrel from "../platform/index.ts".
 * Published harness entry points live under src/entries.
 */

// ── Port interfaces ──────────────────────────────────────────────────────────
export type { ISessionClient } from "./ports/session-client.ts";
export type { IToolFactory } from "./ports/tool-factory.ts";
export type { IEventBridge, CanonicalEventHandler } from "./ports/event-bridge.ts";
export type { IAgentRegistrar } from "./ports/agent-registrar.ts";

// ── Canonical types ──────────────────────────────────────────────────────────
export type {
  CanonicalToolDef,
  CanonicalHostToolCall,
  CanonicalToolContext,
  ToolResult,
  ToolAttachment,
  CanonicalEvent,
  CanonicalEventType,
  AgentDefinition,
  DeprecatedInfo,
} from "./types.ts";

// ── Context and capabilities ─────────────────────────────────────────────────
export type { PlatformContext } from "./context.ts";
export type { PlatformCapabilities } from "./capabilities.ts";
export {
  opencodeCapabilities,
  fullCapabilities,
  piCapabilities,
  dshCapabilities,
  codexCapabilities,
  antigravityCapabilities,
  minimalCapabilities,
} from "./capabilities.ts";
export { resolvePlatformCapabilities } from "./registry.ts";

// ── Factory ──────────────────────────────────────────────────────────────────
export { defineTool } from "./ports/tool-factory.ts";
