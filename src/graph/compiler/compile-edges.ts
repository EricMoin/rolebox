import { compareText, isIdentifierString } from "../domain/reading.ts";
import type { IssueLog } from "./compile-types.ts";
import type { GraphDeclarationV3, NodeDeclarationV3 } from "./declaration-v3.ts";
import type { CompiledEdge } from "./plan.ts";
import { issue } from "./compile-support.ts";

/** One edge as read from the declaration, with the slot it came from. */
export interface EdgeReading {
  /** Position in the declaration's `edges` array, for diagnostics. */
  readonly index: number;
  readonly from: string;
  readonly to: string;
  /** `null` when the edge binds no outcome at all. */
  readonly outcome: string | null;
}

/**
 * Read every edge, then validate them in canonical (from, to, outcome) order.
 *
 * The path names the edge's DECLARATION slot for a human, while the ORDER of
 * the issues is canonical, so reordering a declaration cannot reorder its
 * diagnostics.
 */
export function readEdges(declaration: GraphDeclarationV3): EdgeReading[] {
  return declaration.edges.map((edge, index) => {
    const rawOutcome: unknown = edge.outcome;
    return {
      index,
      from: edge.from,
      to: edge.to,
      outcome: isIdentifierString(rawOutcome) ? rawOutcome : null,
    };
  });
}

/** Canonical edge order: source, then target, then outcome. */
function compareEdgeReadings(a: EdgeReading, b: EdgeReading): number {
  return (
    compareText(a.from, b.from) ||
    compareText(a.to, b.to) ||
    compareText(a.outcome ?? "", b.outcome ?? "")
  );
}

/** Compile the edges in canonical order. */
export function compileEdges(
  edges: readonly EdgeReading[],
  nodesById: ReadonlyMap<string, NodeDeclarationV3>,
  declaredOutcomes: ReadonlyMap<string, ReadonlySet<string>>,
  log: IssueLog,
): CompiledEdge[] {
  const compiled: CompiledEdge[] = [];
  for (const edge of [...edges].sort(compareEdgeReadings)) {
    const path = `edges[${edge.index}]`;
    const source = nodesById.get(edge.from);
    const target = nodesById.get(edge.to);
    if (source === undefined || target === undefined) {
      const unknown = [
        source === undefined ? `from ${JSON.stringify(edge.from)}` : "",
        target === undefined ? `to ${JSON.stringify(edge.to)}` : "",
      ]
        .filter((part) => part.length > 0)
        .join(" and ");
      log.errors.push(
        issue(
          "unknown-edge-endpoint",
          `edge ${edge.index} names an undeclared ${unknown}`,
          path,
        ),
      );
    }
    if (edge.outcome === null) {
      log.errors.push(
        issue(
          "missing-edge-outcome",
          `edge ${edge.index} (from ${JSON.stringify(edge.from)} to ${JSON.stringify(edge.to)}) binds no outcome — every v3 control edge binds exactly one`,
          path,
        ),
      );
      continue;
    }
    if (
      source !== undefined &&
      !(declaredOutcomes.get(edge.from)?.has(edge.outcome) ?? false)
    ) {
      log.errors.push(
        issue(
          "unknown-outcome-reference",
          `edge ${edge.index} binds outcome ${JSON.stringify(edge.outcome)} which source node ${JSON.stringify(edge.from)} does not declare`,
          path,
        ),
      );
    }
    compiled.push({ from: edge.from, to: edge.to, outcome: edge.outcome });
  }
  return compiled;
}
