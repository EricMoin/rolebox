import { usesDshRoleToolDiscovery } from "../preset-discovery.ts";
import type { DshContextAgent, DshContextOptions, resolveDshSessionContext } from "./session-context.ts";

/** Only a selection in this session, for a tool still granted, expands its guide. */
export function showWorkflowOverview(options: DshContextOptions, agent: DshContextAgent,
  { worker, ownEvents }: ReturnType<typeof resolveDshSessionContext>, grantedNames: readonly string[]): boolean {
  if (!usesDshRoleToolDiscovery({ agent })) return false;
  const granted = new Set(grantedNames);
  const primary = options.primaryDiscovery?.(agent);
  if (primary) return !primary.selected.some(name => granted.has(name));
  if (worker && (worker.toolPresentation?.preload?.some(name => granted.has(name)) ||
      options.workerSelectedTools?.(agent).some(name => granted.has(name)))) return false;

  return !ownEvents.some(event => {
    if (event.type !== "tool/call" && event.type !== "tool/ptc-dispatch") return false;
    const call = event.data as { name?: string; arguments?: unknown } | null;
    if (!call?.name) return false;
    if (granted.has(call.name)) return true;
    if (!worker || call.name !== "graph_worker_tools") return false;
    // Native calls persist raw JSON; nested host dispatches hold parsed arguments.
    try {
      const args = typeof call.arguments === "string" ? JSON.parse(call.arguments) : call.arguments;
      return (args?.action === "describe" || args?.action === "call") && granted.has(args.name);
    } catch { return false; }
  });
}
