import { buildComputerContext } from "../../../../computer/context.ts";
import { COMPUTER_TOOL_NAMES, decideComputerToolGrant } from "../../../../loader/computer-grants.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import type { DshContextAgent, DshContextOptions } from "./session-context.ts";
import type { DshWorkerStartupTools } from "../execution/graph-worker.ts";
import { resolveDshWorkflowPresentation } from "./workflow-context.ts";

const log = createSubLogger("dsh-computer-context");

export function createDshComputerContext(options: DshContextOptions) {
  return (agent: DshContextAgent, roleOverride?: string, workerOverride?: DshWorkerStartupTools): string => {
    try {
      const selected = resolveDshWorkflowPresentation(
        options,
        agent,
        roleOverride,
        workerOverride,
        COMPUTER_TOOL_NAMES,
        decideComputerToolGrant,
      );
      if (selected === undefined) return "";
      const { tools, actual, worker, broker, overview } = selected;
      if (overview) {
        if (broker) return `For desktop tasks, search for computer_ with ${broker}.`;
        if (worker?.toolPresentation && worker.toolPresentation.mode !== "native") {
          return 'For desktop tasks, find computer tools with graph_worker_tools(action="search", query="computer_").';
        }
        return tools.includes("computer_status")
          ? `For desktop tasks, check support and permissions with ${actual("computer_status")} before acting.`
          : "Use the available computer tools when a task requires working with a desktop application.";
      }
      const guide = buildComputerContext({ tools, presentation: worker?.toolPresentation?.mode })
        .replace(/\bcomputer_[a-z_]+\b/g, actual);
      return broker ? `${guide}\nUse ${broker} to describe another desktop tool before calling it.` : guide;
    } catch (error) {
      // Prompt context is fail-soft: a throwing host resolver must not break
      // system prompt assembly (same contract as session-focus/recall).
      log.debug("Computer workflow block unavailable", { error: formatError(error) });
      return "";
    }
  };
}
