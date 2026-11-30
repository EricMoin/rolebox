import { buildComputerContext } from "../../../../computer/context.ts";
import { COMPUTER_TOOL_NAMES, decideComputerToolGrant } from "../../../../loader/computer-grants.ts";
import { workerTaskToolAllowed } from "../../../../graph/host/tool-binding.ts";
import { resolveDshSessionContext, type DshContextAgent, type DshContextOptions } from "./session-context.ts";
import type { DshWorkerStartupTools } from "../execution/graph-worker.ts";
import { showWorkflowOverview } from "./workflow-disclosure.ts";

export function createDshComputerContext(options: DshContextOptions) {
  return (agent: DshContextAgent, roleOverride?: string, workerOverride?: DshWorkerStartupTools): string => {
    const session = resolveDshSessionContext(options, agent, roleOverride, workerOverride);
    const { requestedRoleId, worker } = session;
    const registered = new Set(options.tools(agent));
    const names = options.names?.();
    const actual = (name: string) => names?.get(name) ?? name;
    const tools = COMPUTER_TOOL_NAMES.filter(name => registered.has(actual(name)) &&
      session.role?.config.tools?.[actual(name)] !== false &&
      decideComputerToolGrant({ toolName: name, roleId: requestedRoleId, roles: options.roles() }).granted &&
      (worker === undefined || workerTaskToolAllowed(actual(name), worker.declaredTools, worker.inheritedTools)));
    if (!tools.length) return "";
    const broker = options.primaryDiscovery?.(agent)?.name;
    if (showWorkflowOverview(options, agent, session, tools.map(actual))) {
      if (broker) return `For desktop tasks, search for computer_ with ${broker}.`;
      if (worker?.toolPresentation && worker.toolPresentation.mode !== "native") {
        return 'For desktop tasks, find computer tools with graph_worker_tools(action="search", query="computer_").';
      }
      return tools.includes("computer_status")
        ? `For desktop tasks, check support and permissions with ${actual("computer_status")} before acting.`
        : "Use the available computer tools when a task requires working with a desktop application.";
    }
    const guide = buildComputerContext({ tools, presentation: worker?.toolPresentation?.mode, discoverInvocation: "call" })
      .replace(/\bcomputer_[a-z_]+\b/g, actual);
    return broker ? `${guide}\nUse ${broker} to describe another desktop tool before calling it.` : guide;
  };
}
