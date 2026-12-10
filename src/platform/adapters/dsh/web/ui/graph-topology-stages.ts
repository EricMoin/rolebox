import {
  TOPOLOGY_BAND_CLOSE_CLEARANCE,
  TOPOLOGY_BAND_HEADROOM,
  TOPOLOGY_BAND_LABEL_CHAR_WIDTH,
  TOPOLOGY_BAND_LABEL_GUTTER,
  TOPOLOGY_BAND_LABEL_HEIGHT,
  TOPOLOGY_BAND_LABEL_INSET_X,
  TOPOLOGY_BAND_PADDING,
  TOPOLOGY_BAND_TOP_CLEARANCE,
  TOPOLOGY_BOX_HEIGHT,
  TOPOLOGY_BOX_PORT_MAX_WIDTH,
  TOPOLOGY_CHIP_CLEARANCE,
  TOPOLOGY_COLUMN_GAP,
  TOPOLOGY_EDGE_LABEL_HEIGHT,
  TOPOLOGY_LABEL_CLEARANCE,
  TOPOLOGY_LABEL_ON_EDGE,
  TOPOLOGY_LANE_CLEARANCE,
  TOPOLOGY_LANE_PITCH,
  TOPOLOGY_PADDING_X,
  TOPOLOGY_PADDING_Y,
  TOPOLOGY_PORT_INSET,
  TOPOLOGY_PORT_PITCH,
  TOPOLOGY_PORT_SPREAD,
  TOPOLOGY_RAIL_GAP,
  TOPOLOGY_RANK_GAP,
  TOPOLOGY_SAMPLE_COUNT,
  TOPOLOGY_TURN_RADIUS,
} from "./graph-topology-model.ts";
import type {
  TopologyBand,
  TopologyBox,
  TopologyEdge,
  TopologyInput,
  TopologyLayout,
  TopologyRect,
} from "./graph-topology-model.ts";
import {
  boxWidth,
  chipCandidates,
  drawnSegments,
  fitRoute,
  labelWidth,
  lanePitch,
  nearestInWindow,
  orderChannelLanes,
  polylineToPath,
  portPositions,
  portSpanWidth,
  round2,
  verticalRuns,
  type GroupInfo,
  type Lane,
  type Route,
  type RoutePoint,
  type RouteRunSpan,
} from "./graph-topology-geometry.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

interface ParsedTopology {
  readonly ids: string[];
  readonly index: Map<string, number>;
  readonly froms: number[];
  readonly tos: number[];
  readonly outcomes: string[];
  readonly declaredOutcomes: Map<string, Set<string>>;
}

interface RankedTopology {
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly nodeRank: number[];
  readonly rankCount: number;
  readonly rankMembers: number[][];
  readonly ranks: string[][];
}

interface EdgeClassification {
  readonly isBack: boolean[];
  readonly isSkip: boolean[];
}

interface BoxPlacement {
  readonly widths: number[];
  readonly localX: number[];
  readonly contentRight: number;
  readonly boxOf: (node: number) => { x: number; width: number };
  readonly centreOf: (node: number) => number;
}

interface PortAssignment {
  readonly sourcePort: number[];
  readonly targetPort: number[];
}

interface ChannelPlan {
  readonly railX: number[];
  readonly chipWidth: number[];
  readonly wantsChip: boolean[];
  readonly lanes: Lane[][];
  readonly forwardLane: Array<Lane | null>;
  readonly railOutLane: Array<Lane | null>;
  readonly railInLane: Array<Lane | null>;
  readonly orderedLanes: Lane[][];
}

interface LoopGroupReading {
  readonly groups: GroupInfo[];
  readonly gutterChannel: boolean[];
}

interface ChannelGeometry {
  readonly raisedBandTop: boolean[];
  readonly rankTop: number[];
}

interface RoutePlan {
  readonly routes: Route[];
  readonly verticals: Array<{ edge: number; x: number; y1: number; y2: number }>;
}

function rankBottomOf(rankTop: readonly number[], rank: number): number {
  return rankTop[rank]! + TOPOLOGY_BOX_HEIGHT;
}

export function parseTopologyInput(input: TopologyInput): ParsedTopology | null {
  if (!isRecord(input)) return null;
  // ── Declared nodes, in declaration order, first spelling of an id wins ───
  const rawNodes: unknown = input.nodes;
  const ids: string[] = [];
  const index = new Map<string, number>();
  if (Array.isArray(rawNodes)) {
    for (const entry of rawNodes) {
      if (!isRecord(entry)) continue;
      const id = entry.id;
      if (typeof id !== "string" || index.has(id)) continue;
      index.set(id, ids.length);
      ids.push(id);
    }
  }
  if (ids.length === 0) return null;

  // ── Declared edges, deduplicated, self- and unknown-endpoint edges dropped ─
  const rawEdges: unknown = input.edges;
  const froms: number[] = [];
  const tos: number[] = [];
  const outcomes: string[] = [];
  // The outcomes each source DECLARES, counted before any edge is dropped: the
  // chip rule is about the node's own fan-out, so a duplicate or unroutable
  // edge still proves its source is divergent.
  const declaredOutcomes = new Map<string, Set<string>>();
  const seenEdges = new Set<string>();
  if (Array.isArray(rawEdges)) {
    for (const entry of rawEdges) {
      if (!isRecord(entry)) continue;
      const from = entry.from;
      const to = entry.to;
      const outcome = entry.outcome;
      if (typeof from === "string" && typeof outcome === "string") {
        const bucket = declaredOutcomes.get(from);
        if (bucket === undefined) declaredOutcomes.set(from, new Set([outcome]));
        else bucket.add(outcome);
      }
      if (typeof from !== "string" || typeof to !== "string" || typeof outcome !== "string") {
        continue;
      }
      const source = index.get(from);
      const target = index.get(to);
      if (source === undefined || target === undefined || source === target) continue;
      const key = from + "\u0000" + to + "\u0000" + outcome;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      froms.push(source);
      tos.push(target);
      outcomes.push(outcome);
    }
  }
  return { ids, index, froms, tos, outcomes, declaredOutcomes };
}

export function rankTopology(parsed: ParsedTopology): RankedTopology {
  const { ids, froms, tos } = parsed;
  const nodeCount = ids.length;
  const edgeCount = froms.length;
  const adjacency: number[][] = Array.from({ length: nodeCount }, () => []);
  const reverse: number[][] = Array.from({ length: nodeCount }, () => []);
  for (let i = 0; i < edgeCount; i++) {
    adjacency[froms[i]!]!.push(tos[i]!);
    reverse[tos[i]!]!.push(froms[i]!);
  }

  // ── Strongly connected components (iterative Kosaraju: no recursion) ─────
  const visited = new Array<boolean>(nodeCount).fill(false);
  const finish: number[] = [];
  for (let start = 0; start < nodeCount; start++) {
    if (visited[start]) continue;
    visited[start] = true;
    const stack: Array<{ node: number; next: number }> = [{ node: start, next: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const neighbours = adjacency[top.node]!;
      if (top.next < neighbours.length) {
        const next = neighbours[top.next]!;
        top.next += 1;
        if (!visited[next]) {
          visited[next] = true;
          stack.push({ node: next, next: 0 });
        }
      } else {
        finish.push(top.node);
        stack.pop();
      }
    }
  }

  const component = new Array<number>(nodeCount).fill(-1);
  let componentCount = 0;
  for (let i = finish.length - 1; i >= 0; i--) {
    const start = finish[i]!;
    if (component[start] !== -1) continue;
    component[start] = componentCount;
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop()!;
      for (const next of reverse[node]!) {
        if (component[next] === -1) {
          component[next] = componentCount;
          stack.push(next);
        }
      }
    }
    componentCount += 1;
  }

  // ── Longest path over the condensation, Kahn order, deterministic ties ───
  const componentEdges: Array<Set<number>> = Array.from(
    { length: componentCount },
    () => new Set<number>(),
  );
  const indegree = new Array<number>(componentCount).fill(0);
  for (let i = 0; i < edgeCount; i++) {
    const source = component[froms[i]!]!;
    const target = component[tos[i]!]!;
    if (source === target) continue;
    if (componentEdges[source]!.has(target)) continue;
    componentEdges[source]!.add(target);
    indegree[target] = (indegree[target] ?? 0) + 1;
  }
  // Each component's first node index, so a tie is broken by declaration order.
  const firstIndex = new Array<number>(componentCount).fill(Number.MAX_SAFE_INTEGER);
  for (let node = 0; node < nodeCount; node++) {
    const c = component[node]!;
    if (node < (firstIndex[c] ?? Number.MAX_SAFE_INTEGER)) firstIndex[c] = node;
  }
  const rankOfComponent = new Array<number>(componentCount).fill(0);
  const ready: number[] = [];
  for (let c = 0; c < componentCount; c++) {
    if ((indegree[c] ?? 0) === 0) ready.push(c);
  }
  ready.sort((a, b) => (firstIndex[a] ?? 0) - (firstIndex[b] ?? 0));
  while (ready.length > 0) {
    const current = ready.shift()!;
    for (const target of componentEdges[current]!) {
      rankOfComponent[target] = Math.max(
        rankOfComponent[target] ?? 0,
        (rankOfComponent[current] ?? 0) + 1,
      );
      indegree[target] = (indegree[target] ?? 0) - 1;
      if (indegree[target] === 0) {
        ready.push(target);
        ready.sort((a, b) => (firstIndex[a] ?? 0) - (firstIndex[b] ?? 0));
      }
    }
  }

  const nodeRank = new Array<number>(nodeCount).fill(0);
  for (let node = 0; node < nodeCount; node++) {
    nodeRank[node] = rankOfComponent[component[node]!] ?? 0;
  }
  let maxRank = 0;
  for (const rank of nodeRank) maxRank = Math.max(maxRank, rank);
  const rankCount = maxRank + 1;

  // ── Order within each rank: declaration order and nothing else ───────────
  //
  // Nodes are appended rank by rank in declaration order, so a rank always
  // reads `w-1, w-2, w-3` and the figure is a stable projection of the
  // declaration. No crossing-reduction pass may permute them: the runs stay
  // tidy because an edge's PORTS are ordered by the other end's x instead.
  const rankMembers: number[][] = Array.from({ length: rankCount }, () => []);
  for (let node = 0; node < nodeCount; node++) rankMembers[nodeRank[node]!]!.push(node);
  const ranks: string[][] = rankMembers.map((members) => members.map((node) => ids[node]!));
  return { nodeCount, edgeCount, nodeRank, rankCount, rankMembers, ranks };
}

export function classifyEdges(parsed: ParsedTopology, ranks: RankedTopology): EdgeClassification {
  const { froms, tos } = parsed;
  const { edgeCount, nodeRank } = ranks;
  // ── Edge classification: forward, back (intra-SCC) or rank-skipping ──────
  const isBack: boolean[] = new Array(edgeCount).fill(false);
  const isSkip: boolean[] = new Array(edgeCount).fill(false);
  for (let i = 0; i < edgeCount; i++) {
    const sourceRank = nodeRank[froms[i]!]!;
    const targetRank = nodeRank[tos[i]!]!;
    isBack[i] = targetRank <= sourceRank;
    isSkip[i] = targetRank > sourceRank + 1;
  }
  return { isBack, isSkip };
}

export function placeBoxes(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  edges: EdgeClassification,
): BoxPlacement {
  const { ids, froms, tos } = parsed;
  const { edgeCount, nodeCount, rankMembers, rankCount } = ranks;
  const { isBack } = edges;
  // ── Boxes: width from the id, widened when the node's edges need a pitch ──
  //
  // A box with many edges must be wide enough to spread its ports 16px apart:
  // that is what keeps a chip centred on one lane clear of every other edge
  // crossing it. A modest node keeps its id-sized box.
  const bottomDegree = new Array<number>(nodeCount).fill(0);
  const topDegree = new Array<number>(nodeCount).fill(0);
  for (let i = 0; i < edgeCount; i++) {
    bottomDegree[froms[i]!] = (bottomDegree[froms[i]!] ?? 0) + 1;
    if (isBack[i]!) bottomDegree[tos[i]!] = (bottomDegree[tos[i]!] ?? 0) + 1;
    else topDegree[tos[i]!] = (topDegree[tos[i]!] ?? 0) + 1;
  }
  const widths = ids.map((id, node) => {
    const ports = Math.max(bottomDegree[node] ?? 0, topDegree[node] ?? 0);
    const pitched = TOPOLOGY_PORT_SPREAD * (ports + 1) + TOPOLOGY_PORT_INSET * 2;
    return Math.max(
      boxWidth(id),
      // The cap bounds an ordinary box. A node whose edges no longer fit at the
      // minimum pitch must widen past it, because distinct same-family port x
      // positions need TOPOLOGY_PORT_PITCH each; capping such a box would fold
      // its later ports back onto earlier ones (exactly collinear runs).
      Math.min(TOPOLOGY_BOX_PORT_MAX_WIDTH, pitched),
      portSpanWidth(ports),
    );
  });
  const rankWidths = rankMembers.map((members) => {
    let total = 0;
    for (const node of members) total += widths[node]!;
    return total + TOPOLOGY_COLUMN_GAP * Math.max(0, members.length - 1);
  });
  let columnWidth = 0;
  for (const width of rankWidths) columnWidth = Math.max(columnWidth, width);
  const localX = new Array<number>(nodeCount).fill(0);
  for (let rank = 0; rank < rankCount; rank++) {
    let cursor = (columnWidth - (rankWidths[rank] ?? 0)) / 2;
    for (const node of rankMembers[rank]!) {
      localX[node] = cursor;
      cursor += widths[node]! + TOPOLOGY_COLUMN_GAP;
    }
  }
  const contentRight = columnWidth;
  const boxOf = (node: number): { x: number; width: number } => ({
    x: localX[node]!,
    width: widths[node]!,
  });
  const centreOf = (node: number): number => localX[node]! + widths[node]! / 2;
  return { widths, localX, contentRight, boxOf, centreOf };
}

export function assignPorts(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  edges: EdgeClassification,
  boxes: BoxPlacement,
): PortAssignment {
  const { froms, tos } = parsed;
  const { edgeCount, nodeCount } = ranks;
  const { isBack } = edges;
  const { boxOf, centreOf } = boxes;
  // ── Ports: distinct x per edge, ordered by the other endpoint's centre ───
  const sourcePort = new Array<number>(edgeCount).fill(0);
  const targetPort = new Array<number>(edgeCount).fill(0);
  const bottomSlots: Array<Array<{ edge: number; role: "source" | "target" }>> = Array.from(
    { length: nodeCount },
    () => [],
  );
  const topSlots: number[][] = Array.from({ length: nodeCount }, () => []);
  for (let i = 0; i < edgeCount; i++) {
    // Every edge leaves its source's BOTTOM edge; a back edge also arrives at
    // its target's BOTTOM edge, so both families share one slot list there.
    bottomSlots[froms[i]!]!.push({ edge: i, role: "source" });
    if (isBack[i]!) bottomSlots[tos[i]!]!.push({ edge: i, role: "target" });
    else topSlots[tos[i]!]!.push(i);
  }
  const otherCentre = (edge: number, node: number): number =>
    froms[edge] === node ? centreOf(tos[edge]!) : centreOf(froms[edge]!);
  for (let node = 0; node < nodeCount; node++) {
    const box = boxOf(node);
    const bottom = [...bottomSlots[node]!].sort(
      (a, b) => otherCentre(a.edge, node) - otherCentre(b.edge, node) || a.edge - b.edge,
    );
    const bottomX = portPositions(box, bottom.length, false);
    for (let k = 0; k < bottom.length; k++) {
      const slot = bottom[k]!;
      if (slot.role === "source") sourcePort[slot.edge] = bottomX[k]!;
      else targetPort[slot.edge] = bottomX[k]!;
    }
    const top = [...topSlots[node]!].sort(
      (a, b) => otherCentre(a, node) - otherCentre(b, node) || a - b,
    );
    const topX = portPositions(box, top.length, true);
    for (let k = 0; k < top.length; k++) targetPort[top[k]!] = topX[k]!;
  }
  return { sourcePort, targetPort };
}

export function planChannels(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  edges: EdgeClassification,
  boxes: BoxPlacement,
  ports: PortAssignment,
): ChannelPlan {
  const { ids, declaredOutcomes, froms, tos, outcomes } = parsed;
  const { edgeCount, nodeRank, rankCount } = ranks;
  const { isBack, isSkip } = edges;
  const { contentRight } = boxes;
  const { sourcePort, targetPort } = ports;
  // ── Rails: one lane per rank-skipping edge, right of the box columns ─────
  const railX = new Array<number>(edgeCount).fill(0);
  let railIndex = 0;
  for (let i = 0; i < edgeCount; i++) {
    if (!isSkip[i]!) continue;
    railX[i] = round2(
      contentRight + TOPOLOGY_RAIL_GAP + railIndex * TOPOLOGY_LANE_PITCH,
    );
    railIndex += 1;
  }

  // ── Chips: only where the source is divergent, or the edge is a back edge ─
  const distinctOutcomes = ids.map((id) => declaredOutcomes.get(id)?.size ?? 0);
  const chipWidth = outcomes.map((outcome) => labelWidth(outcome));
  const wantsChip: boolean[] = new Array(edgeCount).fill(false);
  for (let i = 0; i < edgeCount; i++) {
    wantsChip[i] = isBack[i]! || (distinctOutcomes[froms[i]!] ?? 0) >= 2;
  }

  // ── One lane per horizontal run, packed inside its own channel ───────────
  const lanes: Lane[][] = Array.from({ length: rankCount }, () => []);
  const forwardLane = new Array<Lane | null>(edgeCount).fill(null);
  const railOutLane = new Array<Lane | null>(edgeCount).fill(null);
  const railInLane = new Array<Lane | null>(edgeCount).fill(null);
  for (let i = 0; i < edgeCount; i++) {
    const sourceRank = nodeRank[froms[i]!]!;
    const targetRank = nodeRank[tos[i]!]!;
    const chip = wantsChip[i]!;
    if (isBack[i]!) {
      const lane: Lane = {
        edge: i,
        channel: sourceRank,
        kind: "back",
        x1: sourcePort[i]!,
        x2: targetPort[i]!,
        chip,
        y: 0,
      };
      lanes[sourceRank]!.push(lane);
      forwardLane[i] = lane;
    } else if (!isSkip[i]!) {
      const lane: Lane = {
        edge: i,
        channel: sourceRank,
        kind: "forward",
        x1: sourcePort[i]!,
        x2: targetPort[i]!,
        chip,
        y: 0,
      };
      lanes[sourceRank]!.push(lane);
      forwardLane[i] = lane;
    } else {
      const out: Lane = {
        edge: i,
        channel: sourceRank,
        kind: "rail-out",
        x1: sourcePort[i]!,
        x2: railX[i]!,
        chip,
        y: 0,
      };
      const back: Lane = {
        edge: i,
        channel: targetRank - 1,
        kind: "rail-in",
        x1: railX[i]!,
        x2: targetPort[i]!,
        chip,
        y: 0,
      };
      lanes[sourceRank]!.push(out);
      lanes[targetRank - 1]!.push(back);
      railOutLane[i] = out;
      railInLane[i] = back;
    }
  }
  const orderedLanes = lanes.map((channel) => orderChannelLanes(channel));
  return { railX, chipWidth, wantsChip, lanes, forwardLane, railOutLane, railInLane, orderedLanes };
}

export function readLoopGroups(
  input: TopologyInput,
  parsed: ParsedTopology,
  ranks: RankedTopology,
): LoopGroupReading {
  const { index } = parsed;
  const { nodeRank, rankCount } = ranks;
  // ── Loop groups: members, the ranks they span, their own edges ───────────
  //
  // A band has to be read two ways: it must enclose the boxes, arcs and chips
  // of its OWN loop, and it must stay clear of every node outside it. Both are
  // decided from the placed geometry below, so the group keeps its member set
  // and rank span here.
  const gutterChannel = new Array<boolean>(rankCount).fill(false);
  const groups: GroupInfo[] = [];
  const rawGroups: unknown = input.loopGroups;
  if (Array.isArray(rawGroups)) {
    for (const entry of rawGroups) {
      if (!isRecord(entry)) continue;
      const id = entry.id;
      const declared = entry.nodes;
      if (typeof id !== "string" || !Array.isArray(declared)) continue;
      const members = new Set<string>();
      const memberNodes: number[] = [];
      let top = Number.MAX_SAFE_INTEGER;
      let bottom = -1;
      for (const member of declared) {
        if (typeof member !== "string") continue;
        const at = index.get(member);
        if (at === undefined || members.has(member)) continue;
        members.add(member);
        memberNodes.push(at);
        const rank = nodeRank[at]!;
        top = Math.min(top, rank);
        bottom = Math.max(bottom, rank);
      }
      if (bottom < 0) continue;
      groups.push({ id, top, bottom, members, memberNodes });
      // The band's label gutter is reserved out of the channel that ends at
      // its first covered rank, so a chip can never be painted over its name.
      if (top > 0) gutterChannel[top - 1] = true;
    }
  }
  return { groups, gutterChannel };
}

export function measureChannels(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  edges: EdgeClassification,
  channels: ChannelPlan,
  groupReading: LoopGroupReading,
): ChannelGeometry {
  const { ids, froms, tos } = parsed;
  const { nodeRank, rankCount } = ranks;
  const { isBack } = edges;
  const { orderedLanes } = channels;
  const { groups, gutterChannel } = groupReading;
  // ── Lane depths inside a channel: gap-independent, pitch by pitch ────────
  //
  // A lane's depth below its rank's box row depends only on the lane order and
  // the pitches, never on the rank gap, so the band reserve below can be
  // measured before the gaps are known.
  const topPad = (lane: Lane): number =>
    lane.chip ? TOPOLOGY_CHIP_CLEARANCE : TOPOLOGY_LANE_CLEARANCE;
  const laneDepths: number[][] = orderedLanes.map((channel) => {
    const depths: number[] = [];
    let depth = 0;
    for (let k = 0; k < channel.length; k++) {
      depth += k === 0 ? topPad(channel[0]!) : lanePitch(channel[k - 1]!, channel[k]!);
      depths.push(depth);
    }
    return depths;
  });

  // ── Bands that must close over the channel above their top rank ──────────
  //
  // A loop's own hairpin lies BELOW its lowest member rank, but ink can also
  // sit in the channel ABOVE its highest one: a chip on an edge from a
  // divergent node above into a member of that top rank is drawn there. A band
  // whose top stayed in the label gutter would leave that chip outside it, so
  // the border rises to the top of that channel instead. The channel's lanes
  // then shift down by `bandTopOffset` (the rank gap grows by the same amount,
  // so the rhythm is unchanged) until every chip keeps the full band padding
  // inside the raised border, with TOPOLOGY_BAND_TOP_CLEARANCE left below the
  // rank above. The label keeps its own gutter above the member row.
  const raisedBandTop = new Array<boolean>(rankCount).fill(false);
  for (const group of groups) {
    if (group.top === 0) continue;
    for (const lane of orderedLanes[group.top - 1]!) {
      if (!lane.chip) continue;
      const source = ids[froms[lane.edge]!]!;
      const target = ids[tos[lane.edge]!]!;
      if (!group.members.has(source) && !group.members.has(target)) continue;
      raisedBandTop[group.top - 1] = true;
      break;
    }
  }
  const bandTopOffset = new Array<number>(rankCount).fill(0);
  for (let channel = 0; channel < rankCount; channel++) {
    if (!raisedBandTop[channel]!) continue;
    const channelLanes = orderedLanes[channel]!;
    const channelDepths = laneDepths[channel]!;
    let topmost = Number.POSITIVE_INFINITY;
    for (let k = 0; k < channelLanes.length; k++) {
      if (!channelLanes[k]!.chip) continue;
      topmost = Math.min(topmost, channelDepths[k]! - TOPOLOGY_EDGE_LABEL_HEIGHT / 2);
    }
    if (!Number.isFinite(topmost)) continue;
    bandTopOffset[channel] = Math.max(
      0,
      TOPOLOGY_BAND_PADDING + TOPOLOGY_BAND_TOP_CLEARANCE - topmost,
    );
  }

  // ── Rank gaps: one per channel, grown by its own lane count ──────────────
  const required: number[] = orderedLanes.map((channel, index) => {
    if (channel.length === 0) return 0;
    let total = topPad(channel[0]!) + topPad(channel[channel.length - 1]!);
    for (let k = 1; k < channel.length; k++) total += lanePitch(channel[k - 1]!, channel[k]!);
    if (gutterChannel[index]!) total += TOPOLOGY_BAND_HEADROOM;
    total += bandTopOffset[index]!;
    return total;
  });

  // A band also closes BELOW its own loop: under its deepest back arc or chip
  // it needs the band padding, and above the next rank's boxes it needs the
  // close clearance. The channel under a group's lowest member rank therefore
  // reserves that depth, so the band can never be cut by a box.
  const bandClose: number[] = new Array<number>(rankCount).fill(0);
  for (const group of groups) {
    const channel = group.bottom;
    if (channel + 1 >= rankCount) continue;
    const lanes = orderedLanes[channel]!;
    const depths = laneDepths[channel]!;
    let deepest = 0;
    for (let k = 0; k < lanes.length; k++) {
      const lane = lanes[k]!;
      const source = ids[froms[lane.edge]!]!;
      const target = ids[tos[lane.edge]!]!;
      const ownBack = isBack[lane.edge]! && group.members.has(source) && group.members.has(target);
      const ownChip = lane.chip && (group.members.has(source) || group.members.has(target));
      if (!ownBack && !ownChip) continue;
      const bottom = depths[k]! + (lane.chip ? TOPOLOGY_EDGE_LABEL_HEIGHT / 2 : 0);
      deepest = Math.max(deepest, bottom);
    }
    if (deepest <= 0) continue;
    bandClose[channel] = Math.max(
      bandClose[channel]!,
      deepest + TOPOLOGY_BAND_PADDING + TOPOLOGY_BAND_CLOSE_CLEARANCE,
    );
  }

  // The floor keeps the busiest channel at most twice the quietest one, so the
  // vertical rhythm stays visibly regular however busy one channel gets.
  const need = required.map((value, index) => Math.max(value, bandClose[index]!));
  let maxNeed = TOPOLOGY_RANK_GAP;
  for (const value of need) maxNeed = Math.max(maxNeed, value);
  const gapFloor = Math.max(TOPOLOGY_RANK_GAP, maxNeed / 2);
  const rankGap = need.map((value) => Math.max(gapFloor, value));
  const rankTop: number[] = [];
  let cursorY = 0;
  for (let rank = 0; rank < rankCount; rank++) {
    rankTop[rank] = cursorY;
    cursorY += TOPOLOGY_BOX_HEIGHT + (rankGap[rank] ?? TOPOLOGY_RANK_GAP);
  }
  for (let rank = 0; rank < rankCount; rank++) {
    const channel = orderedLanes[rank]!;
    const depths = laneDepths[rank]!;
    for (let k = 0; k < channel.length; k++) {
      channel[k]!.y = rankBottomOf(rankTop, rank) + bandTopOffset[rank]! + depths[k]!;
    }
  }
  return { raisedBandTop, rankTop };
}

export function buildRoutes(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  edges: EdgeClassification,
  ports: PortAssignment,
  channels: ChannelPlan,
  geometry: ChannelGeometry,
): RoutePlan {
  const { froms, tos } = parsed;
  const { edgeCount, nodeRank } = ranks;
  const { isBack, isSkip } = edges;
  const { sourcePort, targetPort } = ports;
  const { forwardLane, railOutLane, railInLane, railX } = channels;
  const { rankTop } = geometry;
  // ── Routes: orthogonal polylines through the node's own ports ────────────
  const routes: Route[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const sourceRank = nodeRank[froms[i]!]!;
    const targetRank = nodeRank[tos[i]!]!;
    const back = isBack[i]!;
    const points: RoutePoint[] = [];
    if (back) {
      const lane = forwardLane[i]!;
      points.push(
        { x: sourcePort[i]!, y: rankBottomOf(rankTop, sourceRank) },
        { x: sourcePort[i]!, y: lane.y },
        { x: targetPort[i]!, y: lane.y },
        { x: targetPort[i]!, y: rankBottomOf(rankTop, sourceRank) },
      );
    } else if (!isSkip[i]!) {
      const lane = forwardLane[i]!;
      points.push(
        { x: sourcePort[i]!, y: rankBottomOf(rankTop, sourceRank) },
        { x: sourcePort[i]!, y: lane.y },
        { x: targetPort[i]!, y: lane.y },
        { x: targetPort[i]!, y: rankTop[targetRank]! },
      );
    } else {
      const out = railOutLane[i]!;
      const inbound = railInLane[i]!;
      points.push(
        { x: sourcePort[i]!, y: rankBottomOf(rankTop, sourceRank) },
        { x: sourcePort[i]!, y: out.y },
        { x: railX[i]!, y: out.y },
        { x: railX[i]!, y: inbound.y },
        { x: targetPort[i]!, y: inbound.y },
        { x: targetPort[i]!, y: rankTop[targetRank]! },
      );
    }
    routes.push({ points, back });
  }
  const verticals: Array<{ edge: number; x: number; y1: number; y2: number }> = [];
  for (let i = 0; i < routes.length; i++) {
    for (const run of verticalRuns(routes[i]!.points)) {
      verticals.push({ edge: i, x: run.x, y1: run.y1, y2: run.y2 });
    }
  }
  return { routes, verticals };
}

export function placeChips(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  channels: ChannelPlan,
  geometry: ChannelGeometry,
  groupReading: LoopGroupReading,
  routePlan: RoutePlan,
): Array<TopologyEdge["label"]> {
  const { ids, tos } = parsed;
  const { edgeCount, nodeRank } = ranks;
  const { chipWidth, wantsChip } = channels;
  const { rankTop } = geometry;
  const { groups } = groupReading;
  const { routes, verticals } = routePlan;
  // ── Chips: centred on their own run, clear of every other edge ───────────
  //
  // The fit reads the SAME samples the acceptance instrument reads (300 equal
  // arc-length steps along the drawn path): `own` is the distance to its own
  // path, `clearance` the distance to every other edge's path. A chip must sit
  // on its own line and well away from everyone else's, so the candidate that
  // maximises the worse of those two margins wins.
  const fits = routes.map((route) =>
    fitRoute(drawnSegments(route.points, TOPOLOGY_TURN_RADIUS), TOPOLOGY_SAMPLE_COUNT),
  );
  const chips: Array<TopologyRect | null> = new Array(edgeCount).fill(null);
  // A chip of an edge that ENTERS a member of a loop's top rank belongs inside
  // that band, and a rank-skipping edge owns two runs: only the one beside the
  // target rank is below the band's raised top, so it is preferred over the
  // lane far above the loop. That run always exists, so no chip is ever lost.
  const encloseableY = new Array<number>(edgeCount).fill(Number.NEGATIVE_INFINITY);
  for (let i = 0; i < edgeCount; i++) {
    const target = ids[tos[i]!]!;
    const targetRank = nodeRank[tos[i]!]!;
    for (const group of groups) {
      if (group.top !== targetRank || group.top === 0) continue;
      if (!group.members.has(target)) continue;
      encloseableY[i] = Math.max(
        encloseableY[i]!,
        rankBottomOf(rankTop, group.top - 1) + TOPOLOGY_BAND_TOP_CLEARANCE,
      );
    }
  }
  for (let i = 0; i < edgeCount; i++) {
    if (!wantsChip[i]!) continue;
    const width = chipWidth[i]!;
    const fit = fits[i]!;
    let chosen:
      | { run: RouteRunSpan; centre: number; own: number; clearance: number; drift: number }
      | null = null;
    const preferredRuns = fit.runs.filter((run) => run.y >= encloseableY[i]! - 1e-9);
    for (const run of preferredRuns.length > 0 ? preferredRuns : fit.runs) {
      const blockers = verticals
        .filter(
          (vertical) =>
            vertical.edge !== i &&
            vertical.y1 < run.y - 0.25 &&
            vertical.y2 > run.y + 0.25,
        )
        .map((vertical) => vertical.x);
      const nearby: RoutePoint[] = [];
      for (let other = 0; other < edgeCount; other++) {
        if (other === i) continue;
        for (const sample of fits[other]!.samples) {
          if (Math.abs(sample.y - run.y) <= TOPOLOGY_LABEL_CLEARANCE + 1) nearby.push(sample);
        }
      }
      const runMid = (run.x1 + run.x2) / 2;
      for (const centre of chipCandidates(run, fit, blockers)) {
        const own = nearestInWindow(centre, run.y, fit.samples, 4);
        let clearance = Number.POSITIVE_INFINITY;
        for (const sample of nearby) {
          const distance = Math.hypot(sample.x - centre, sample.y - run.y);
          if (distance < clearance) clearance = distance;
        }
        const candidate = {
          run,
          centre,
          own,
          clearance,
          drift: Math.abs(centre - runMid),
        };
        if (chosen === null) {
          chosen = candidate;
          continue;
        }
        // Being ON the line is a hard requirement, so an on-line candidate
        // always wins; among those, the one furthest from every other edge
        // does. Only if a run offers nothing on its own line does the closer
        // (and then the better-separated) candidate win.
        const chosenOn = chosen.own <= TOPOLOGY_LABEL_ON_EDGE + 1e-9;
        const candidateOn = own <= TOPOLOGY_LABEL_ON_EDGE + 1e-9;
        if (candidateOn !== chosenOn) {
          if (candidateOn) chosen = candidate;
          continue;
        }
        if (candidateOn) {
          const better =
            clearance > chosen.clearance + 1e-9 ||
            (Math.abs(clearance - chosen.clearance) <= 1e-9 &&
              (own < chosen.own - 1e-9 ||
                (Math.abs(own - chosen.own) <= 1e-9 && candidate.drift < chosen.drift)));
          if (better) chosen = candidate;
          continue;
        }
        const better =
          own < chosen.own - 1e-9 ||
          (Math.abs(own - chosen.own) <= 1e-9 && clearance > chosen.clearance + 1e-9);
        if (better) chosen = candidate;
      }
    }
    if (chosen === null) continue;
    chips[i] = {
      x: round2(chosen.centre - width / 2),
      y: round2(chosen.run.y - TOPOLOGY_EDGE_LABEL_HEIGHT / 2),
      width,
      height: TOPOLOGY_EDGE_LABEL_HEIGHT,
    };
  }
  return chips;
}

export function buildBands(
  parsed: ParsedTopology,
  ranks: RankedTopology,
  edges: EdgeClassification,
  boxes: BoxPlacement,
  geometry: ChannelGeometry,
  groupReading: LoopGroupReading,
  routePlan: RoutePlan,
  chips: Array<TopologyEdge["label"]>,
): TopologyBand[] {
  const { ids, froms, tos } = parsed;
  const { edgeCount, nodeRank } = ranks;
  const { isBack } = edges;
  const { widths, localX } = boxes;
  const { rankTop, raisedBandTop } = geometry;
  const { groups } = groupReading;
  const { routes } = routePlan;
  // ── Loop-group bands: around everything their own loop draws ─────────────
  //
  // A band is measured from the geometry that has ALREADY been placed, never
  // from its member rows alone: the member boxes, the group's own back arcs
  // and every chip its own edges carry all belong inside it. Its top is the
  // reserved label gutter above the highest member box, raised over the whole
  // channel above that row when a chip of a member-touching edge is drawn
  // there; its sides and bottom are that ink plus the band padding.
  //
  // Documented contract (the review's R3): one rectangle can only bound a
  // group whose members are CONTIGUOUS in each rank they occupy — a non-member
  // declared between two members of one rank necessarily falls inside that
  // rectangle, and RQ6 forbids reordering the rank to avoid it. Nested groups
  // likewise produce two overlapping rectangles. Every live declaration's
  // group is contiguous and unnested; per-member sub-outlines would be the way
  // to cover the other shapes, and that is a design change, not a fix.
  const bands: TopologyBand[] = groups.map((group) => {
    let left = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    const include = (x: number, y: number, width: number, height: number): void => {
      left = Math.min(left, x);
      right = Math.max(right, x + width);
      bottom = Math.max(bottom, y + height);
    };
    for (const node of group.memberNodes) {
      include(localX[node]!, rankTop[nodeRank[node]!]!, widths[node]!, TOPOLOGY_BOX_HEIGHT);
    }
    for (let i = 0; i < edgeCount; i++) {
      const source = ids[froms[i]!]!;
      const target = ids[tos[i]!]!;
      const ownBack = isBack[i]! && group.members.has(source) && group.members.has(target);
      if (ownBack) {
        for (const point of routes[i]!.points) include(point.x, point.y, 0, 0);
      }
      const chip = chips[i];
      if (chip !== null && (group.members.has(source) || group.members.has(target))) {
        include(chip.x, chip.y, chip.width, chip.height);
      }
    }
    const raised = group.top > 0 && raisedBandTop[group.top - 1]!;
    const y = raised
      ? rankBottomOf(rankTop, group.top - 1) + TOPOLOGY_BAND_TOP_CLEARANCE
      : rankTop[group.top]! - TOPOLOGY_BAND_HEADROOM;
    const x = left - TOPOLOGY_BAND_PADDING;
    const width = right - left + TOPOLOGY_BAND_PADDING * 2;
    return {
      id: group.id,
      x,
      y,
      width,
      height: bottom + TOPOLOGY_BAND_PADDING - y,
      label: {
        x: x + TOPOLOGY_BAND_LABEL_INSET_X,
        // The label keeps its place in the gutter above the member row, even
        // when the border above it has risen over the channel.
        y: rankTop[group.top]! - TOPOLOGY_BAND_HEADROOM + TOPOLOGY_BAND_LABEL_GUTTER -
          TOPOLOGY_BAND_LABEL_HEIGHT,
        width: Math.max(1, Math.round(group.id.length * TOPOLOGY_BAND_LABEL_CHAR_WIDTH)),
        height: TOPOLOGY_BAND_LABEL_HEIGHT,
      },
    };
  });
  return bands;
}

export function emitLayout(
  parsed: ParsedTopology,
  ranked: RankedTopology,
  placement: BoxPlacement,
  geometry: ChannelGeometry,
  routePlan: RoutePlan,
  chips: Array<TopologyEdge["label"]>,
  bands: TopologyBand[],
): TopologyLayout {
  const { ids, froms, tos, outcomes } = parsed;
  const { edgeCount, rankCount, rankMembers, ranks } = ranked;
  const { widths, localX } = placement;
  const { rankTop } = geometry;
  const { routes } = routePlan;
  // ── Canvas: the exact ink bounding box plus one padding per side ─────────
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const include = (x: number, y: number, width: number, height: number): void => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + width);
    maxY = Math.max(maxY, y + height);
  };
  for (let rank = 0; rank < rankCount; rank++) {
    for (const node of rankMembers[rank]!) {
      include(localX[node]!, rankTop[rank]!, widths[node]!, TOPOLOGY_BOX_HEIGHT);
    }
  }
  for (const route of routes) {
    for (const point of route.points) include(point.x, point.y, 0, 0);
  }
  for (const chip of chips) {
    if (chip !== null) include(chip.x, chip.y, chip.width, chip.height);
  }
  for (const band of bands) {
    include(band.x, band.y, band.width, band.height);
    include(band.label.x, band.label.y, band.label.width, band.label.height);
  }
  const offsetX = TOPOLOGY_PADDING_X - minX;
  const offsetY = TOPOLOGY_PADDING_Y - minY;
  const width = Math.ceil(maxX + offsetX + TOPOLOGY_PADDING_X);
  const height = Math.ceil(maxY + offsetY + TOPOLOGY_PADDING_Y);
  const shiftX = (x: number): number => round2(x + offsetX);
  const shiftY = (y: number): number => round2(y + offsetY);

  const boxes: TopologyBox[] = [];
  for (let rank = 0; rank < rankCount; rank++) {
    for (const node of rankMembers[rank]!) {
      boxes.push({
        id: ids[node]!,
        x: shiftX(localX[node]!),
        y: shiftY(rankTop[rank]!),
        width: widths[node]!,
        height: TOPOLOGY_BOX_HEIGHT,
        rank,
      });
    }
  }

  const edges: TopologyEdge[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const route = routes[i]!;
    const chip = chips[i] ?? null;
    edges.push({
      from: ids[froms[i]!]!,
      to: ids[tos[i]!]!,
      outcome: outcomes[i]!,
      d: polylineToPath(
        drawnSegments(
          route.points.map((point) => ({ x: shiftX(point.x), y: shiftY(point.y) })),
          TOPOLOGY_TURN_RADIUS,
        ),
      ),
      back: route.back,
      label:
        chip === null
          ? null
          : {
              x: shiftX(chip.x),
              y: shiftY(chip.y),
              width: chip.width,
              height: chip.height,
            },
    });
  }

  const shiftedBands: TopologyBand[] = bands.map((band) => ({
    id: band.id,
    x: shiftX(band.x),
    y: shiftY(band.y),
    width: band.width,
    height: band.height,
    label: {
      x: shiftX(band.label.x),
      y: shiftY(band.label.y),
      width: band.label.width,
      height: band.label.height,
    },
  }));

  return { width, height, ranks, boxes, edges, bands: shiftedBands };
}
