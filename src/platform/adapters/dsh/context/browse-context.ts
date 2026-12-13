import { buildBrowseContext } from "../../../../browse/context.ts";
import { BROWSE_TOOL_NAMES, decideBrowseToolGrant } from "../../../../loader/browse-grants.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import type { DshContextAgent, DshContextOptions } from "./session-context.ts";
import type { DshWorkerStartupTools } from "../execution/graph-worker.ts";
import { resolveDshWorkflowPresentation } from "./workflow-context.ts";

const log = createSubLogger("dsh-browse-context");

/**
 * The browse workflow block for one dsh session — the `browse_*` counterpart of
 * `createDshComputerContext`.
 *
 * A name is advertised only when the host actually registered it (under
 * whatever alias the collision probe gave it), the acting role's `tools:` map
 * grants it, and — for a graph worker — the node's declared grant admits it.
 * The rendered block is then rewritten to the registered aliases, so the prompt
 * names the tool the model must call. Fail-soft: a throwing host resolver
 * renders `''` instead of breaking prompt assembly.
 */
export function createDshBrowseContext(options: DshContextOptions) {
  return (agent: DshContextAgent, roleOverride?: string, workerOverride?: DshWorkerStartupTools): string => {
    try {
      const selected = resolveDshWorkflowPresentation(
        options,
        agent,
        roleOverride,
        workerOverride,
        BROWSE_TOOL_NAMES,
        decideBrowseToolGrant,
      );
      if (selected === undefined) return "";
      const { tools, actual, worker, broker, overview } = selected;
      if (overview) {
        if (broker) return `For web pages, search for browse_ with ${broker}.`;
        return worker?.toolPresentation && worker.toolPresentation.mode !== "native"
          ? 'For web pages, find browser tools with graph_worker_tools(action="search", query="browse_").'
          : "Use the available browser tools to work with web pages.";
      }
      const guide = buildBrowseContext({ tools, presentation: worker?.toolPresentation?.mode })
        .replace(/\bbrowse_[a-z_]+\b/g, actual);
      return broker ? `${guide}\nUse ${broker} to describe another browser tool before calling it.` : guide;
    } catch (error) {
      log.debug("Browse workflow block unavailable", { error: formatError(error) });
      return "";
    }
  };
}
