/**
 * CLI compatibility surface for the shared monitor state reader.
 * The implementation lives in `src/platform/state/reader.ts` so the TUI and
 * entry points consume state without importing the CLI layer.
 */
export * from "../../../platform/state/reader.ts";
