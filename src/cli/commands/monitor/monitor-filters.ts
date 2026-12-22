import type { MonitorSnapshot } from "./monitor-reader.ts";
import { filterAndSortTasks } from "../renderer/table-helpers.ts";
import { computeDispatchSummary } from "../../../platform/state/compute.ts";

export interface MonitorTaskFilterOptions {
  all?: boolean;
  agent?: string;
  status?: string;
  sort?: string;
}

/**
 * Apply the monitor's task selection and ordering to a snapshot for
 * machine-readable output modes. Human rendering applies the same
 * `filterAndSortTasks` contract inside `renderTasks`; JSON and export outputs
 * consume the filtered snapshot so `--all`, `--agent`, `--status` and `--sort`
 * have one meaning across modes. Other snapshot sections stay unfiltered.
 */
export function applyMonitorFilters(
  snapshot: MonitorSnapshot,
  options: MonitorTaskFilterOptions = {},
): MonitorSnapshot {
  const tasks = filterAndSortTasks(
    snapshot.tasks,
    options.all === true,
    options.agent,
    options.status,
    options.sort,
  );
  return {
    ...snapshot,
    tasks,
    dispatchSummary: computeDispatchSummary(tasks),
  };
}
