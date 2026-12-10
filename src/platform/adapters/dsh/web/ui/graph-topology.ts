/**
 * Public facade for the engine-graph topology geometry.
 *
 * The declaration shapes and geometry constants live in
 * `graph-topology-model.ts`, the pure path/routing primitives in
 * `graph-topology-geometry.ts`, and the staged layout pipeline in
 * `graph-topology-stages.ts` / `graph-topology-layout.ts`. This module keeps the
 * original import surface (`types`, `TOPOLOGY_*` constants and
 * `layoutGraphTopology`) for callers and tests.
 */
export * from "./graph-topology-model.ts";
export { layoutGraphTopology } from "./graph-topology-layout.ts";
