/**
 * Opencode platform adapters — barrel export.
 */

export {
  OpencodeAgentRegistrar,
  OpencodeAgentRegistrarError,
} from "./agent-registrar.ts";
export type {
  OpencodeAgentRegistrarFailure,
  OpencodeAgentRegistrarOperation,
  OpencodeAgentSyncResult,
} from "./agent-registrar.ts";
export { OpencodeSessionAdapter } from "./session.ts";
export {
  normalizeOpencodeEvent,
  mapOpencodeEventType,
} from "./event-bridge.ts";
