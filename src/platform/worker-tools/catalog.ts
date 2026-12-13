import type { WorkerToolPage, WorkerToolQuery, WorkerToolSummary } from "./types.ts";

/**
 * Catalog ordering comparator.
 *
 * Locale-aware to preserve the observable ordering of existing discovery
 * surfaces; switching to a deterministic code-unit comparator would change the
 * order for mixed-case/non-ASCII names and is tracked as a separate behavior
 * decision.
 */
function compareToolNames(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name);
}

/** Discovery by name is safe only when the name identifies one implementation. */
export function uniqueToolCatalog<T extends { name: string }>(tools: readonly T[]): T[] {
  const nameCounts = new Map<string, number>();
  for (const tool of tools) nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
  return tools.filter(tool => nameCounts.get(tool.name) === 1).sort(compareToolNames);
}

/** Case-fold catalog search text (locale-aware; preserved behavior). */
function foldSearchText(value: string): string {
  return value.toLocaleLowerCase();
}

function queryTerms(query: string | undefined): string[] {
  return foldSearchText((query ?? "").trim()).split(/\s+/).filter(Boolean);
}

function toolMatchesQuery(tool: WorkerToolSummary, terms: readonly string[], source: string | undefined): boolean {
  if (source !== undefined && tool.source !== source) return false;
  const text = foldSearchText(`${tool.name} ${tool.description} ${tool.source ?? ""}`);
  return terms.every(term => text.includes(term));
}

/** Return a bounded directory page without sending every tool's input schema. */
export function pageToolCatalog(catalog: readonly WorkerToolSummary[], query: WorkerToolQuery): WorkerToolPage {
  const offset = boundedInteger(query.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, "offset");
  const limit = boundedInteger(query.limit ?? 20, 1, 100, "limit");
  const terms = queryTerms(query.query);
  const tools = catalog.filter(tool => toolMatchesQuery(tool, terms, query.source));
  const page = tools.slice(offset, offset + limit).map(({ name, description, source }) => ({
    name, description, ...(source === undefined ? {} : { source }),
  }));
  return {
    tools: page, offset, total: tools.length,
    ...(offset + page.length < tools.length ? { nextOffset: offset + page.length } : {}),
  };
}

export function boundedInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  return value;
}
