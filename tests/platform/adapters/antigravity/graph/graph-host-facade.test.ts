/**
 * Behavior-preservation regressions for the AntigravityGraphHost facade after
 * splitting host-driven runtime, sync, wait, scheduler, and ConversationService
 * delivery into focused modules.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AntigravitySubagentDispatch } from "../../../../../src/platform/adapters/antigravity/graph/graph-host.ts";
import {
  declareHostDrivenSingle,
  executeToolJson,
  leadRole,
  makeTrackedTempDirs,
  openGraphHostHarness,
} from "./graph-host-fixtures.ts";

let workspaceDir: string;
let storeRoot: string;
let stateDir: string;
const tempDirs = makeTrackedTempDirs();

beforeEach(() => {
  workspaceDir = tempDirs.make("rolebox-agy-facade-ws-");
  storeRoot = tempDirs.make("rolebox-agy-facade-store-");
  stateDir = tempDirs.make("rolebox-agy-facade-state-");
});

afterEach(() => {
  tempDirs.cleanup();
});

describe("AntigravityGraphHost facade", () => {
  it("keeps graph_status augmentation, public projections, and idempotent close behavior", async () => {
    const harness = openGraphHostHarness({
      workspaceDir,
      stateDir,
      storeRoot,
      roles: [leadRole],
      env: {},
      pollIntervalMs: 20,
    });
    try {
      const tools = harness.graphHost.createTools();
      const parentCtx = harness.context("parent-facade", "lead");
      const declared = await declareHostDrivenSingle(tools, parentCtx, {
        name: "facade-graph",
        prompt: "Work.",
      });
      const dispatch = declared.pending_subagent_dispatches[0]!;

      expect(harness.graphHost.pendingDispatchesFor("facade-graph", "parent-facade")).toEqual([
        dispatch,
      ]);
      expect(harness.graphHost.pendingDispatchesFor("facade-graph", "unrelated")).toEqual([]);
      expect(harness.graphHost.unrecoverableDispatchesFor("facade-graph")).toEqual([]);
      await harness.graphHost.syncHostDrivenWorkers();

      const status = await executeToolJson<{
        execution_mode: string;
        next_action: string;
        pending_subagent_dispatches: AntigravitySubagentDispatch[];
      }>(
        tools,
        "graph_status",
        { graph_id: "facade-graph", format: "json" },
        parentCtx,
      );
      expect(status.execution_mode).toBe("antigravity_subagent");
      expect(status.pending_subagent_dispatches).toEqual([dispatch]);
      expect(status.next_action).toContain("pending_subagent_dispatches");

      expect(harness.stateStore.inspectWorkerLaunch(dispatch.launch_token).kind).toBe("pending");
      harness.graphHost.close();
      harness.graphHost.close();
      expect(harness.stateStore.inspectWorkerLaunch(dispatch.launch_token)).toEqual({
        kind: "absent",
      });
      expect(harness.graphHost.pendingDispatchesFor("facade-graph", "parent-facade")).toEqual([]);
    } finally {
      harness.close();
    }
  });
});
