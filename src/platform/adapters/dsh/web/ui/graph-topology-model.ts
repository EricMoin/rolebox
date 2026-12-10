
/** One declared node, in declaration order. `agent` is carried for callers. */
export interface TopologyNodeInput {
  readonly id: string;
  readonly agent?: string;
}

/** One declared control edge: an outcome of `from` routes to `to`. */
export interface TopologyEdgeInput {
  readonly from: string;
  readonly to: string;
  readonly outcome: string;
}

/** One declared loop group (members and the cycle they bound). */
export interface TopologyLoopGroupInput {
  readonly id: string;
  readonly nodes: readonly string[];
}

/** Everything the layout needs — exactly the declaration's own shape. */
export interface TopologyInput {
  readonly nodes: readonly TopologyNodeInput[];
  readonly edges: readonly TopologyEdgeInput[];
  readonly loopGroups?: readonly TopologyLoopGroupInput[];
}

/** One node box. `rank` is the condensation rank (0 = topmost row). */
export interface TopologyBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rank: number;
}

/** An axis-aligned rectangle in the figure's own coordinates. */
export interface TopologyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * One drawn edge. `d` is the orthogonal polyline (rounded corners, `M`/`L`/`Q`
 * only); `back` marks an edge whose target rank is not strictly greater than
 * its source's (the intra-SCC hairpin, drawn dashed below its rank row);
 * `label` is the outcome chip's rectangle — `null` when the chip is
 * suppressed because the source declares only one outgoing outcome.
 */
export interface TopologyEdge {
  from: string;
  to: string;
  outcome: string;
  d: string;
  back: boolean;
  label: TopologyRect | null;
}

/** One loop-group field, covering the ranks its members occupy. */
export interface TopologyBand {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The band label's own reserved box, inside the band's top gutter. */
  label: TopologyRect;
}

/** The finished drawing: intrinsic size, ranks, boxes, edges and bands. */
export interface TopologyLayout {
  width: number;
  height: number;
  ranks: string[][];
  boxes: TopologyBox[];
  edges: TopologyEdge[];
  bands: TopologyBand[];
}

// ── Geometry constants ─────────────────────────────────────────────────────
//
// Every number the figure is drawn from lives here, so the panel styles only
// colour and the tests assert against names instead of magic values.

/** Padding between the canvas edge and the drawn ink, per side. */
export const TOPOLOGY_PADDING_X = 14;
export const TOPOLOGY_PADDING_Y = 12;
/** Fixed box height — one rank row is exactly this tall. */
export const TOPOLOGY_BOX_HEIGHT = 34;
/** Narrowest box (a one-character id). */
export const TOPOLOGY_BOX_MIN_WIDTH = 64;
/** Widest box — a long id ellipsizes rather than widening a rank forever. */
export const TOPOLOGY_BOX_MAX_WIDTH = 168;
/** Estimated advance width of one id character at the label's font size. */
export const TOPOLOGY_BOX_CHAR_WIDTH = 7;
/** Width allowance: the state mark's column, the label's padding and gaps. */
export const TOPOLOGY_BOX_TEXT_PADDING = 45;
/** Fixed gap between two boxes of one rank. */
export const TOPOLOGY_COLUMN_GAP = 18;
/** The base gap between two rank rows — one quiet lane's worth of channel. */
export const TOPOLOGY_RANK_GAP = 52;
/** Vertical air a plain (chip-less) lane keeps from a box row. */
export const TOPOLOGY_LANE_CLEARANCE = 6;
/** Vertical air a chip-bearing lane keeps from a box row (chip half + air). */
export const TOPOLOGY_CHIP_CLEARANCE = 9;
/** The floor pitch between two lanes of one channel. */
export const TOPOLOGY_LANE_PITCH = 12;
/** The air two chip-bearing lanes keep between their chips. */
export const TOPOLOGY_CHIP_GAP = 4;
/** The state mark's origin inside a box. */
export const TOPOLOGY_MARK_OFFSET_X = 7;
export const TOPOLOGY_MARK_OFFSET_Y = 9;
/** The node label's left inset (past the mark) and right padding. */
export const TOPOLOGY_LABEL_OFFSET_X = 27;
export const TOPOLOGY_LABEL_RIGHT_PADDING = 6;
/** Rough advance width of one label character — the ellipsis budget. */
export const TOPOLOGY_LABEL_CHAR_WIDTH = 6.4;
/** Horizontal inset of the first port from its box's corner. */
export const TOPOLOGY_PORT_INSET = 4;
/**
 * The least x pitch two neighbouring ports should keep: a chip centred on a
 * lane stays clear of every other edge crossing it when the crossings are at
 * least twice its own clearance (2 * 8px) apart, and a box widens to spread a
 * busy top or bottom edge that far.
 */
export const TOPOLOGY_PORT_SPREAD = 16;
/** However busy a box's edge is, it never widens past this. */
export const TOPOLOGY_BOX_PORT_MAX_WIDTH = 260;
/** The least x distance two ports of one box may share. */
export const TOPOLOGY_PORT_PITCH = 2;
/** Room between the box columns and the first skip edge's rail. */
export const TOPOLOGY_RAIL_GAP = 16;
/** The corner radius of an orthogonal turn. */
export const TOPOLOGY_TURN_RADIUS = 5;
/** The outcome chip's fixed height. */
export const TOPOLOGY_EDGE_LABEL_HEIGHT = 14;
export const TOPOLOGY_EDGE_LABEL_MIN_WIDTH = 24;
export const TOPOLOGY_EDGE_LABEL_MAX_WIDTH = 132;
export const TOPOLOGY_EDGE_LABEL_CHAR_WIDTH = 6;
export const TOPOLOGY_EDGE_LABEL_PADDING = 10;
/** Least distance a chip's centre keeps from any other edge's path. */
export const TOPOLOGY_LABEL_CLEARANCE = 8;
/** The most a chip's centre may sit off its OWN path (the checker allows 1.5). */
export const TOPOLOGY_LABEL_ON_EDGE = 1.2;
/**
 * The pitch the acceptance instrument samples a path at (300 spans, so 301
 * points). A chip is fitted against the same grid: on a path longer than
 * `300 * 1.5px` the instrument's own points thin out, and a label that only
 * sits on the drawn line could still fall between two of them.
 */
export const TOPOLOGY_SAMPLE_COUNT = 300;
/** Above this many lanes a channel falls back to a greedy stacking order. */
export const TOPOLOGY_LANE_ORDER_LIMIT = 12;
/** Air between a band's border and the ink of the loop it covers. */
export const TOPOLOGY_BAND_PADDING = 8;
/**
 * Air a band's bottom border keeps above the next rank's boxes. A band closes
 * BELOW its own hairpin, so the channel under a group's lowest member rank
 * reserves this much room for it (the acceptance instrument asks for 4px).
 */
export const TOPOLOGY_BAND_CLOSE_CLEARANCE = 6;
/** The band label's reserved box height. */
export const TOPOLOGY_BAND_LABEL_HEIGHT = 12;
/** The air between the band label's box and the rank it sits above. */
export const TOPOLOGY_BAND_LABEL_GAP = 6;
/** Horizontal inset of the band label inside its band. */
export const TOPOLOGY_BAND_LABEL_INSET_X = 5;
/** Rough advance width of one band-label character. */
export const TOPOLOGY_BAND_LABEL_CHAR_WIDTH = 6;
/** The gutter a band keeps above its first covered rank for its own label. */
export const TOPOLOGY_BAND_LABEL_GUTTER = TOPOLOGY_BAND_LABEL_HEIGHT + TOPOLOGY_BAND_LABEL_GAP;
/** A band's whole headroom above the first rank it covers. */
export const TOPOLOGY_BAND_HEADROOM = TOPOLOGY_BAND_PADDING + TOPOLOGY_BAND_LABEL_GUTTER;
/**
 * The air a RAISED band's top border keeps below the rank above it. A band
 * normally starts in the label gutter above its first member row; when the
 * channel above that row carries a chip of an edge that touches the loop, the
 * border rises over that whole channel instead, and this is the clearance it
 * then keeps from the boxes above.
 */
export const TOPOLOGY_BAND_TOP_CLEARANCE = 2;

