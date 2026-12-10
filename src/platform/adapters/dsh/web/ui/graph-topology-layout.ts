import type { TopologyInput, TopologyLayout } from "./graph-topology-model.ts";
import {
  assignPorts,
  buildBands,
  buildRoutes,
  classifyEdges,
  emitLayout,
  measureChannels,
  parseTopologyInput,
  placeBoxes,
  placeChips,
  planChannels,
  rankTopology,
  readLoopGroups,
} from "./graph-topology-stages.ts";

function emptyTopologyLayout(): TopologyLayout {
  return {
    width: 0,
    height: 0,
    ranks: [],
    boxes: [],
    edges: [],
    bands: [],
  };
}

/**
 * Lay out one declaration as an orthogonal node-link figure.
 *
 * The pipeline keeps each former section of the monolithic body as an explicit
 * stage (`parse → rank → classify → boxes → ports → channels → groups →
 * geometry → routes → chips → bands → emit`). Stages exchange plain data and
 * the order matches the original single-pass computation, so the emitted
 * geometry is byte-identical; the stages are independently testable and the
 * input boundary stays total.
 */
export function layoutGraphTopology(input: TopologyInput): TopologyLayout {
  const parsed = parseTopologyInput(input);
  if (parsed === null) return emptyTopologyLayout();
  const ranks = rankTopology(parsed);
  const edges = classifyEdges(parsed, ranks);
  const boxes = placeBoxes(parsed, ranks, edges);
  const ports = assignPorts(parsed, ranks, edges, boxes);
  const channels = planChannels(parsed, ranks, edges, boxes, ports);
  const groups = readLoopGroups(input, parsed, ranks);
  const geometry = measureChannels(parsed, ranks, edges, channels, groups);
  const routePlan = buildRoutes(parsed, ranks, edges, ports, channels, geometry);
  const chips = placeChips(parsed, ranks, channels, geometry, groups, routePlan);
  const bands = buildBands(parsed, ranks, edges, boxes, geometry, groups, routePlan, chips);
  return emitLayout(parsed, ranks, boxes, geometry, routePlan, chips, bands);
}
