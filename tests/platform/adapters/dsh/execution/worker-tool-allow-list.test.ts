/** Worker allow-lists intersect the inherited catalog, explicit node restriction and registered host tools. */

import { describe, expect, it } from "vitest";

import { resolveDshWorkerToolAllowList } from "../../../../../src/platform/adapters/dsh/execution/outcome-dispatch.ts";
import { DSH_GRAPH_WORKER_TOOLS } from "../../../../../src/platform/adapters/dsh/execution/graph-worker.ts";
import { COMPUTER_TOOL_NAMES } from "../../../../../src/loader/computer-grants.ts";
import { inheritedWorkerTaskTools } from "../../../../../src/graph/domain/worker-tools.ts";

const BASELINE = DSH_GRAPH_WORKER_TOOLS;

/** A registry double: only the names in `names` resolve. */
function registry(names: readonly string[]): (name: string) => boolean {
  const known = new Set(names);
  return (name: string) => known.has(name);
}

describe("the per-request worker allow-list", () => {
  it("reserves Standard's three delegation names even when the role allows the entire catalog", () => {
    const taskTools = ["send_message", "list_agents", "custom_delegate"];
    const candidates = ["subagent", "subagent_fork", "workflow", ...taskTools];
    expect(resolveDshWorkerToolAllowList({ baseline: BASELINE, candidates, declared: candidates,
      inherited: candidates, isRegistered: registry([...BASELINE, ...candidates]) })).toEqual([...BASELINE, ...taskTools]);
  });

  it("inherits parent-authorized LSP reads and writes, including collision aliases", () => {
    const candidates = ["lsp_hover", "lsp_format_document", "lsp_format_range", "lsp_execute_code_action", "rb_lsp_format_document"];
    const allow = resolveDshWorkerToolAllowList({ baseline: BASELINE, candidates,
      inherited: inheritedWorkerTaskTools(candidates), isRegistered: registry([...BASELINE, ...candidates]) });
    expect(allow).toEqual([...BASELINE, ...candidates]);
  });

  it("keeps role-denied LSP writes and aliases out of the worker catalog", () => {
    const candidates = ["lsp_hover", "lsp_format_document", "rb_lsp_format_document", "lsp_format_range", "lsp_execute_code_action"];
    const inherited = inheritedWorkerTaskTools(candidates, {
      "lsp_format_*": false, lsp_execute_code_action: false,
    });
    expect(inherited).toEqual(["lsp_hover"]);
    expect(resolveDshWorkerToolAllowList({ baseline: BASELINE, candidates, inherited, declared: ["lsp_*"],
      isRegistered: registry([...BASELINE, ...candidates]) })).toEqual([...BASELINE, "lsp_hover"]);
  });

  it("cannot expand inherited permissions with an explicit name or prefix", () => {
    expect(resolveDshWorkerToolAllowList({ baseline: BASELINE, declared: ["computer_*", "web_search"],
      inherited: ["computer_screenshot"], candidates: ["computer_screenshot", "computer_click", "web_search", "dispatch"],
      isRegistered: registry([...BASELINE, "computer_screenshot", "computer_click", "web_search", "dispatch"]),
    })).toEqual([...BASELINE, "computer_screenshot"]);
  });

  it("inherits registered task candidates for an absent restriction", () => {
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      candidates: ["computer_screenshot"],
      isRegistered: registry(["computer_screenshot", "graph_submit_outcome"]),
    });
    expect(allow).toEqual(["graph_submit_outcome", "computer_screenshot"]);
  });

  it("adds a declared prefix's REGISTERED names, in candidate order", () => {
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      declared: ["computer_*"],
      // `computer_move` is declared by the wildcard but NOT registered.
      candidates: ["computer_screenshot", "computer_move", "computer_click"],
      isRegistered: registry([
        ...BASELINE,
        "computer_screenshot",
        "computer_click",
      ]),
    });
    expect(allow).toEqual([...BASELINE, "computer_screenshot", "computer_click"]);
  });

  it("does not use legacy node names to expand the parent catalog", () => {
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      declared: ["browser_open"],
      // The composed candidate set does not carry the host's own tool.
      candidates: ["computer_screenshot"],
      isRegistered: registry([...BASELINE, "browser_open"]),
    });
    expect(allow).toEqual([...BASELINE]);
  });

  it("inherits registered tools regardless of legacy node names", () => {
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      declared: ["browser_open"],
      candidates: ["browser_open", "computer_screenshot"],
      isRegistered: registry([...BASELINE, "computer_screenshot"]),
    });
    expect(allow).toEqual([...BASELINE, "computer_screenshot"]);
  });

  it("cannot re-open the graph face, whatever the node declares", () => {
    const graphFace = [
      "graph_declare",
      "graph_status",
      "graph_control",
      "graph_audit",
      "graph_submit_outcome",
    ];
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      declared: ["graph_*", "graph_status"],
      candidates: graphFace,
      isRegistered: registry([...graphFace, ...COMPUTER_TOOL_NAMES]),
    });
    // The baseline is kept (that is the worker's own delivery channel); every
    // OTHER graph name stays out even though it is registered and matched by
    // the declared entry.
    expect(allow).toEqual([...BASELINE]);
  });

  it("treats a predicate that throws as 'not registered'", () => {
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      declared: ["computer_*"],
      candidates: ["computer_screenshot"],
      isRegistered: () => {
        throw new Error("the registry read failed");
      },
    });
    expect(allow).toEqual([]);
  });

  it("de-duplicates and freezes the answer", () => {
    const allow = resolveDshWorkerToolAllowList({
      baseline: BASELINE,
      declared: ["graph_submit_outcome", "computer_*"],
      candidates: [...BASELINE, "computer_screenshot"],
      isRegistered: registry([...BASELINE, "computer_screenshot"]),
    });
    expect(allow).toEqual([...BASELINE, "computer_screenshot"]);
    expect(Object.isFrozen(allow)).toBe(true);
  });
});
