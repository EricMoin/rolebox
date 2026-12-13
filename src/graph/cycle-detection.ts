/** The only two fields cycle detection reads from an edge. */
interface CycleEdge {
  readonly from: string;
  readonly to: string;
}

/** One Tarjan result: the SCCs plus the self-loop membership set. */
interface TarjanResult {
  /** Components keyed by discovery order; each list is in pop order. */
  readonly components: Map<number, string[]>;
  /** Nodes with an edge to themselves — a cyclic component of one node. */
  readonly selfLoop: Set<string>;
}

/** Whether a value is a usable endpoint identifier. */
function isNodeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Read one edge's endpoints, or `null` when it is not a readable edge. */
function readEndpoints(edge: unknown): CycleEdge | null {
  if (typeof edge !== "object" || edge === null) return null;
  let from: unknown;
  let to: unknown;
  try {
    from = Reflect.get(edge, "from");
    to = Reflect.get(edge, "to");
  } catch {
    return null;
  }
  if (!isNodeId(from) || !isNodeId(to)) return null;
  return { from, to };
}

/**
 * Compute strongly-connected components over a set of edges. Nodes are derived
 * from the edges themselves (a node absent from every edge is acyclic by
 * definition and needs no component).
 */
export function stronglyConnectedComponents(
  edges: readonly unknown[],
): TarjanResult {
  const nodeSet = new Set<string>();
  const readable: CycleEdge[] = [];
  for (const edge of edges) {
    const endpoints = readEndpoints(edge);
    if (endpoints === null) continue;
    readable.push(endpoints);
    nodeSet.add(endpoints.from);
    nodeSet.add(endpoints.to);
  }
  const nodes = [...nodeSet];

  const adj = new Map<string, string[]>();
  const selfLoop = new Set<string>();
  for (const node of nodes) adj.set(node, []);
  for (const edge of readable) {
    if (edge.from === edge.to) selfLoop.add(edge.from);
    adj.get(edge.from)?.push(edge.to);
  }

  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components = new Map<number, string[]>();

  let index = 0;
  let componentId = 0;

  /** One suspended DFS frame; `next` is the adjacency slot to read next. */
  interface Frame {
    readonly node: string;
    next: number;
  }

  function enterFrame(frames: Frame[], node: string): void {
    indices.set(node, index);
    lowlink.set(node, index);
    index++;
    stack.push(node);
    onStack.add(node);
    frames.push({ node, next: 0 });
  }

  // Explicit stack: a deep chain must not overflow the JavaScript call stack.
  // The frame loop mirrors recursive Tarjan's visit/discover/back-edge/return
  // order so component ids and pop order stay identical to the recursive form.
  for (const root of nodes) {
    if (indices.has(root)) continue;
    const frames: Frame[] = [];
    enterFrame(frames, root);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const neighbors = adj.get(frame.node) ?? [];
      if (frame.next < neighbors.length) {
        const neighbor = neighbors[frame.next]!;
        frame.next++;
        if (!indices.has(neighbor)) {
          enterFrame(frames, neighbor);
        } else if (onStack.has(neighbor)) {
          lowlink.set(
            frame.node,
            Math.min(lowlink.get(frame.node) ?? 0, indices.get(neighbor) ?? 0),
          );
        }
        continue;
      }

      frames.pop();
      if (frames.length > 0) {
        const parent = frames[frames.length - 1]!.node;
        lowlink.set(
          parent,
          Math.min(lowlink.get(parent) ?? 0, lowlink.get(frame.node) ?? 0),
        );
      }

      if (lowlink.get(frame.node) === indices.get(frame.node)) {
        const component: string[] = [];
        let popped = stack.pop();
        while (popped !== undefined) {
          onStack.delete(popped);
          component.push(popped);
          if (popped === frame.node) break;
          popped = stack.pop();
        }
        components.set(componentId, component);
        componentId++;
      }
    }
  }

  return { components, selfLoop };
}

/** A component is cyclic when it has more than one node or is a self-loop. */
export function isCyclicComponent(
  component: readonly string[],
  selfLoop: ReadonlySet<string>,
): boolean {
  if (component.length > 1) return true;
  const only = component[0];
  return only !== undefined && selfLoop.has(only);
}
