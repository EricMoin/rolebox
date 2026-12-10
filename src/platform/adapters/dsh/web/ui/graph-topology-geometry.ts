import {
  TOPOLOGY_BOX_CHAR_WIDTH,
  TOPOLOGY_BOX_MAX_WIDTH,
  TOPOLOGY_BOX_MIN_WIDTH,
  TOPOLOGY_BOX_TEXT_PADDING,
  TOPOLOGY_CHIP_GAP,
  TOPOLOGY_EDGE_LABEL_CHAR_WIDTH,
  TOPOLOGY_EDGE_LABEL_HEIGHT,
  TOPOLOGY_EDGE_LABEL_MAX_WIDTH,
  TOPOLOGY_EDGE_LABEL_MIN_WIDTH,
  TOPOLOGY_EDGE_LABEL_PADDING,
  TOPOLOGY_LABEL_CLEARANCE,
  TOPOLOGY_LANE_ORDER_LIMIT,
  TOPOLOGY_LANE_PITCH,
  TOPOLOGY_PORT_INSET,
  TOPOLOGY_PORT_PITCH,
} from "./graph-topology-model.ts";

// ── Local structural guard (the payload is untrusted) ──────────────────────

/** One vertex of a route, in the layout's local coordinate space. */
export interface RoutePoint {
  x: number;
  y: number;
}

/** A route's polyline plus the metadata the emit stage needs. */
export interface Route {
  points: RoutePoint[];
  back: boolean;
}

/** Deterministic box width from an id's length, clamped to the exported range. */
export function boxWidth(id: string): number {
  const estimated = id.length * TOPOLOGY_BOX_CHAR_WIDTH + TOPOLOGY_BOX_TEXT_PADDING;
  return Math.min(
    TOPOLOGY_BOX_MAX_WIDTH,
    Math.max(TOPOLOGY_BOX_MIN_WIDTH, Math.round(estimated)),
  );
}

/** Deterministic outcome-chip size from the outcome text's length. */
export function labelWidth(outcome: string): number {
  const estimated = outcome.length * TOPOLOGY_EDGE_LABEL_CHAR_WIDTH + TOPOLOGY_EDGE_LABEL_PADDING;
  return Math.min(
    TOPOLOGY_EDGE_LABEL_MAX_WIDTH,
    Math.max(TOPOLOGY_EDGE_LABEL_MIN_WIDTH, Math.round(estimated)),
  );
}

/** One decimal at most, so the emitted path text is stable and readable. */
export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** A bottom port's own half-pixel column: even integers only. */
export function snapEven(x: number): number {
  return 2 * Math.round((x - 0.5) / 2) + 0.5;
}

/** A top port's own half-pixel column: odd integers only. */
export function snapOdd(x: number): number {
  return 2 * Math.round((x - 1.5) / 2) + 1.5;
}

/**
 * The width a box needs to carry `count` ports on one edge at the minimum
 * pitch: the same spread the port pass walks, plus one pitch of slack for the
 * half-pixel family snap.
 */
export function portSpanWidth(count: number): number {
  return TOPOLOGY_PORT_INSET * 2 + TOPOLOGY_PORT_PITCH * (count + 2);
}

/**
 * Distinct port x positions for one box edge, ordered left to right.
 *
 * `count` ports are spread over the box's middle, then snapped onto the
 * family's own half-pixel grid (bottom = even, top = odd) so no two families
 * can ever share a vertical run. The box is always sized so that spread
 * already keeps at least {@link TOPOLOGY_PORT_PITCH} between neighbours (see
 * {@link portSpanWidth} in the width pass), so the monotone push below only
 * absorbs the snap: a port is never clamped back onto an earlier one, because
 * two ports folded together would draw two exactly collinear vertical runs.
 */
export function portPositions(
  box: { x: number; width: number },
  count: number,
  odd: boolean,
): number[] {
  const inner = Math.max(2, box.width - TOPOLOGY_PORT_INSET * 2);
  const out: number[] = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < count; k++) {
    const raw = box.x + TOPOLOGY_PORT_INSET + (inner * (k + 1)) / (count + 1);
    let x = odd ? snapOdd(raw) : snapEven(raw);
    if (x < previous + TOPOLOGY_PORT_PITCH) x = previous + TOPOLOGY_PORT_PITCH;
    out.push(round2(x));
    previous = x;
  }
  return out;
}

/** One piece of the emitted route: a straight run or a rounded corner. */
export type RoundedSegment =
  | { kind: "L"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "Q"; x1: number; y1: number; cx: number; cy: number; x2: number; y2: number };

/**
 * The route as the pieces that are actually emitted: every interior vertex
 * becomes a small arc when both of its legs are long enough, so the corner
 * radius here is exactly the one `polylineToPath` writes (and the one the fit
 * below measures against).
 */
export function roundedSegments(points: RoutePoint[], radius: number): RoundedSegment[] {
  const segments: RoundedSegment[] = [];
  if (points.length < 2) return segments;
  let cursor = points[0]!;
  for (let i = 1; i < points.length - 1; i++) {
    const corner = points[i]!;
    const next = points[i + 1]!;
    const inLength = Math.hypot(cursor.x - corner.x, cursor.y - corner.y);
    const outLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const r = inLength === 0 || outLength === 0
      ? 0
      : Math.min(radius, inLength / 2, outLength / 2);
    if (r <= 0.5) {
      segments.push({ kind: "L", x1: cursor.x, y1: cursor.y, x2: corner.x, y2: corner.y });
      cursor = corner;
      continue;
    }
    const approachX = corner.x + ((cursor.x - corner.x) / inLength) * r;
    const approachY = corner.y + ((cursor.y - corner.y) / inLength) * r;
    const leaveX = corner.x + ((next.x - corner.x) / outLength) * r;
    const leaveY = corner.y + ((next.y - corner.y) / outLength) * r;
    segments.push({
      kind: "L",
      x1: cursor.x,
      y1: cursor.y,
      x2: approachX,
      y2: approachY,
    });
    segments.push({
      kind: "Q",
      x1: approachX,
      y1: approachY,
      cx: corner.x,
      cy: corner.y,
      x2: leaveX,
      y2: leaveY,
    });
    cursor = { x: leaveX, y: leaveY };
  }
  const last = points[points.length - 1]!;
  segments.push({ kind: "L", x1: cursor.x, y1: cursor.y, x2: last.x, y2: last.y });
  return segments;
}

/** Distance from a point to one line segment. */
export function pointToSegment(
  x: number,
  y: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSquared = dx * dx + dy * dy;
  let t = 0;
  if (lengthSquared > 0) {
    t = ((x - x1) * dx + (y - y1) * dy) / lengthSquared;
    t = Math.max(0, Math.min(1, t));
  }
  return Math.hypot(x - (x1 + dx * t), y - (y1 + dy * t));
}

/** The very segments the path is written from, at their emitted precision. */
export function drawnSegments(points: RoutePoint[], radius: number): RoundedSegment[] {
  return roundedSegments(points, radius).map((segment) =>
    segment.kind === "L"
      ? {
          kind: "L" as const,
          x1: round2(segment.x1),
          y1: round2(segment.y1),
          x2: round2(segment.x2),
          y2: round2(segment.y2),
        }
      : {
          kind: "Q" as const,
          x1: round2(segment.x1),
          y1: round2(segment.y1),
          cx: round2(segment.cx),
          cy: round2(segment.cy),
          x2: round2(segment.x2),
          y2: round2(segment.y2),
        },
  );
}

/** One straight horizontal run of a route, with its own span on the path. */
export interface RouteRunSpan {
  y: number;
  x1: number;
  x2: number;
  arcStart: number;
  arcEnd: number;
}

/** Everything the chip fit needs to know about one edge's drawn route. */
export interface RouteFit {
  segments: RoundedSegment[];
  /** The instrument's own points: equal arc-length steps along the path. */
  samples: RoutePoint[];
  runs: RouteRunSpan[];
  total: number;
}

/**
 * Serialize an orthogonal polyline with rounded corners: `M`, `L` and `Q`
 * only, every coordinate rounded to two decimals so the text is stable.
 */
export function polylineToPath(segments: RoundedSegment[]): string {
  if (segments.length === 0) return "";
  const first = segments[0]!;
  const parts: string[] = ["M " + first.x1 + " " + first.y1];
  for (const segment of segments) {
    if (segment.kind === "L") {
      parts.push("L " + segment.x2 + " " + segment.y2);
    } else {
      parts.push(
        "Q " + segment.cx + " " + segment.cy + " " + segment.x2 + " " + segment.y2,
      );
    }
  }
  return parts.join(" ");
}

/**
 * Measure one drawn route the way the acceptance instrument does: flatten it
 * (each rounded corner into short chords), walk it once for the cumulative arc
 * length, then read off the equal arc-length sample points and the arc span of
 * every straight horizontal run.
 */
export function fitRoute(segments: RoundedSegment[], sampleCount: number): RouteFit {
  const points: RoutePoint[] = [];
  const cumulative: number[] = [];
  const runSpans: RouteRunSpan[] = [];
  let total = 0;
  const start = segments[0];
  if (start === undefined) {
    return { segments, samples: [], runs: [], total: 0 };
  }
  let cursor: RoutePoint = { x: start.x1, y: start.y1 };
  points.push(cursor);
  cumulative.push(0);
  for (const segment of segments) {
    if (segment.kind === "L") {
      const length = Math.hypot(segment.x2 - segment.x1, segment.y2 - segment.y1);
      const arcStart = total;
      total += length;
      points.push({ x: segment.x2, y: segment.y2 });
      cumulative.push(total);
      if (Math.abs(segment.y1 - segment.y2) < 1e-9) {
        runSpans.push({
          y: segment.y1,
          x1: Math.min(segment.x1, segment.x2),
          x2: Math.max(segment.x1, segment.x2),
          arcStart,
          arcEnd: total,
        });
      }
      cursor = { x: segment.x2, y: segment.y2 };
    } else {
      const steps = 64;
      let previous = cursor;
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const u = 1 - t;
        const x =
          u * u * segment.x1 + 2 * u * t * segment.cx + t * t * segment.x2;
        const y =
          u * u * segment.y1 + 2 * u * t * segment.cy + t * t * segment.y2;
        total += Math.hypot(x - previous.x, y - previous.y);
        points.push({ x, y });
        cumulative.push(total);
        previous = { x, y };
      }
      cursor = previous;
    }
  }
  const samples: RoutePoint[] = [];
  if (total <= 0) {
    samples.push(points[0]!);
  } else {
    let at = 0;
    for (let index = 0; index <= sampleCount; index++) {
      const target = (total * index) / sampleCount;
      while (at < cumulative.length - 2 && cumulative[at + 1]! < target) at += 1;
      const spanStart = cumulative[at]!;
      const spanEnd = cumulative[at + 1]!;
      const t = spanEnd === spanStart ? 0 : (target - spanStart) / (spanEnd - spanStart);
      const from = points[at]!;
      const to = points[at + 1]!;
      samples.push({
        x: Math.round((from.x + (to.x - from.x) * t) * 100) / 100,
        y: Math.round((from.y + (to.y - from.y) * t) * 100) / 100,
      });
    }
  }
  return { segments, samples, runs: runSpans, total };
}

/** The least distance from a point to any sample inside a y window. */
export function nearestInWindow(
  x: number,
  y: number,
  samples: RoutePoint[],
  window: number,
): number {
  let best = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    if (Math.abs(sample.y - y) > window) continue;
    const distance = Math.hypot(sample.x - x, sample.y - y);
    if (distance < best) best = distance;
  }
  return best;
}

/** Every vertical run of a route, as the lines a chip must keep clear of. */
export function verticalRuns(points: RoutePoint[]): Array<{ x: number; y1: number; y2: number }> {
  const out: Array<{ x: number; y1: number; y2: number }> = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (Math.abs(a.x - b.x) > 1e-9) continue;
    out.push({ x: a.x, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y) });
  }
  return out;
}

/**
 * Every x worth trying for a chip's centre on one run: the run's own sample
 * points first (a centre there sits exactly on the line the instrument reads),
 * then its ends, an even spread across it, and the points exactly one
 * clearance away from each edge crossing this lane. The fit below then
 * measures each candidate against the real sample sets.
 */
export function chipCandidates(run: RouteRunSpan, fit: RouteFit, blockers: number[]): number[] {
  const out: number[] = [];
  const push = (value: number): void => {
    const clamped = Math.min(run.x2, Math.max(run.x1, value));
    if (!out.some((existing) => Math.abs(existing - clamped) < 0.05)) out.push(clamped);
  };
  for (const sample of fit.samples) {
    if (Math.abs(sample.y - run.y) > 0.5) continue;
    if (sample.x < run.x1 - 0.01 || sample.x > run.x2 + 0.01) continue;
    push(sample.x);
  }
  push(run.x1);
  push(run.x2);
  const spread = 8;
  for (let k = 1; k < spread; k++) {
    push(run.x1 + ((run.x2 - run.x1) * k) / spread);
  }
  const inside = blockers
    .filter((x) => x >= run.x1 - TOPOLOGY_LABEL_CLEARANCE && x <= run.x2 + TOPOLOGY_LABEL_CLEARANCE)
    .sort((a, b) => a - b);
  for (let i = 0; i < inside.length; i++) {
    push(inside[i]! + TOPOLOGY_LABEL_CLEARANCE);
    push(inside[i]! - TOPOLOGY_LABEL_CLEARANCE);
    if (i + 1 < inside.length) push((inside[i]! + inside[i + 1]!) / 2);
  }
  return out;
}

/** One horizontal run of one edge, waiting for its own lane. */
export interface Lane {
  edge: number;
  channel: number;
  kind: "forward" | "back" | "rail-out" | "rail-in";
  x1: number;
  x2: number;
  chip: boolean;
  y: number;
}

/** One declared loop group resolved against the laid-out graph. */
export interface GroupInfo {
  id: string;
  /** Rank of its highest member box. */
  top: number;
  /** Rank of its lowest member box. */
  bottom: number;
  /** Its member node ids, for the "does this edge touch the loop?" test. */
  members: ReadonlySet<string>;
  /** Its member node indices, in declaration order. */
  memberNodes: number[];
}

/** The x of every vertical that leaves a lane DOWNWARD inside its channel. */
export function laneDownVerticals(lane: Lane): number[] {
  // A forward edge drops from its lane into the target's top port; a rail-in
  // lane does the same. A back edge only rises, and a rail-out lane leaves the
  // channel along the rail — which is right of every port, so it crosses none.
  return lane.kind === "forward" || lane.kind === "rail-in" ? [lane.x2] : [];
}

/** The x of every vertical that leaves a lane UPWARD inside its channel. */
export function laneUpVerticals(lane: Lane): number[] {
  // A rail-in lane's upward leg IS the rail (right of every port): no crossing.
  if (lane.kind === "rail-in") return [];
  // A back edge rises out of its lane twice: into the source and into the
  // target, both on the rank row above.
  if (lane.kind === "back") return [lane.x1, lane.x2];
  return [lane.x1];
}

/**
 * How many times the two lanes' own verticals would cut the other's run when
 * `above` sits in a shallower lane than `below`. This is the exact crossing
 * count of the pair inside one channel, so ordering the lanes by it removes
 * every crossing that is not forced by the layered drawing itself.
 */
export function laneCrossings(above: Lane, below: Lane): number {
  let count = 0;
  const belowLo = Math.min(below.x1, below.x2);
  const belowHi = Math.max(below.x1, below.x2);
  for (const x of laneDownVerticals(above)) if (x > belowLo && x < belowHi) count += 1;
  const aboveLo = Math.min(above.x1, above.x2);
  const aboveHi = Math.max(above.x1, above.x2);
  for (const x of laneUpVerticals(below)) if (x > aboveLo && x < aboveHi) count += 1;
  return count;
}

/** The deterministic reading order of a channel before crossing reduction. */
export function laneBaseOrder(a: Lane, b: Lane): number {
  return (
    Math.min(a.x1, a.x2) - Math.min(b.x1, b.x2) ||
    Math.max(a.x1, a.x2) - Math.max(b.x1, b.x2) ||
    a.edge - b.edge ||
    kindOrder(a.kind) - kindOrder(b.kind)
  );
}

/**
 * Stack one channel's lanes so that as few of them cross as possible: a subset
 * DP finds the exact minimum-crossing order for a realistic channel (up to
 * `TOPOLOGY_LANE_ORDER_LIMIT` lanes), and a greedy insertion handles a
 * pathological one. Ties keep the deterministic reading order.
 */
export function orderChannelLanes(channel: Lane[]): Lane[] {
  const base = [...channel].sort(laneBaseOrder);
  const count = base.length;
  if (count <= 1) return base;
  if (count > TOPOLOGY_LANE_ORDER_LIMIT) {
    const ordered: Lane[] = [];
    for (const lane of base) {
      let at = ordered.length;
      let best = Number.POSITIVE_INFINITY;
      for (let position = 0; position <= ordered.length; position++) {
        let cost = 0;
        for (let i = 0; i < position; i++) cost += laneCrossings(ordered[i]!, lane);
        for (let i = position; i < ordered.length; i++) cost += laneCrossings(lane, ordered[i]!);
        if (cost < best) {
          best = cost;
          at = position;
        }
      }
      ordered.splice(at, 0, lane);
    }
    return ordered;
  }
  const size = 1 << count;
  const best = new Float64Array(size).fill(Number.POSITIVE_INFINITY);
  const pick = new Int32Array(size).fill(-1);
  best[0] = 0;
  for (let mask = 1; mask < size; mask++) {
    for (let k = 0; k < count; k++) {
      if ((mask & (1 << k)) === 0) continue;
      const rest = mask & ~(1 << k);
      const previous = best[rest]!;
      if (previous === Number.POSITIVE_INFINITY) continue;
      let extra = 0;
      for (let j = 0; j < count; j++) {
        if ((rest & (1 << j)) === 0) continue;
        extra += laneCrossings(base[j]!, base[k]!);
      }
      if (previous + extra < best[mask]! - 1e-9) {
        best[mask] = previous + extra;
        pick[mask] = k;
      }
    }
  }
  const ordered: Lane[] = [];
  let mask = size - 1;
  while (mask > 0) {
    const k = pick[mask]!;
    ordered.push(base[k]!);
    mask &= ~(1 << k);
  }
  ordered.reverse();
  return ordered;
}

/** The stable tie-break rank of a lane's kind. */
export function kindOrder(kind: Lane["kind"]): number {
  return kind === "forward" ? 0 : kind === "back" ? 1 : kind === "rail-out" ? 2 : 3;
}

/** The least centre distance two adjacent lanes of one channel may keep. */
export function lanePitch(above: Lane, below: Lane): number {
  const half = (lane: Lane): number => (lane.chip ? TOPOLOGY_EDGE_LABEL_HEIGHT / 2 : 1);
  const needed =
    half(above) + half(below) + (above.chip && below.chip ? TOPOLOGY_CHIP_GAP : 0);
  return Math.max(TOPOLOGY_LANE_PITCH, needed);
}

/**
 * Lay one declared graph out as ranks of boxes with orthogonal, lane-routed
 * edges between them.
 *
 * Defensive by contract: a missing or malformed payload, an unknown endpoint,
 * a self-edge, a duplicate edge or a non-string id is DROPPED rather than
 * thrown. Empty input returns the zero-size layout.
 */
