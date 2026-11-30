import type { WorkerToolPage, WorkerToolQuery, WorkerToolSummary } from "./types.ts";

/** Discovery by name is safe only when the name identifies one implementation. */
export function uniqueToolCatalog<T extends { name: string }>(tools: readonly T[]): T[] {
  const byName = new Map<string, T | undefined>();
  for (const tool of tools) byName.set(tool.name, byName.has(tool.name) ? undefined : tool);
  return [...byName.values()].filter(tool => tool !== undefined).sort((a, b) => a.name.localeCompare(b.name));
}

/** Return a bounded directory page without sending every tool's input schema. */
export function pageToolCatalog(catalog: readonly WorkerToolSummary[], query: WorkerToolQuery): WorkerToolPage {
  const offset = boundedInteger(query.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, "offset");
  const limit = boundedInteger(query.limit ?? 20, 1, 100, "limit");
  const terms = (query.query ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const tools = catalog.filter(tool => {
    if (query.source !== undefined && tool.source !== query.source) return false;
    const text = `${tool.name} ${tool.description} ${tool.source ?? ""}`.toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  });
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
