// Vitest serves a module imported with `?real` as the real, unmocked module
// (see the `?` transform in vitest.config.ts). TypeScript cannot model an
// ambient wildcard that `export *`s a relative module (TS2439), so declare the
// real paths module shape here and let static `?real` importers cast the
// namespace through the canonical module type.
declare module "*paths.ts?real" {
  const realPathsModule: typeof import("../../src/cli/paths.ts");
  export default realPathsModule;
}
