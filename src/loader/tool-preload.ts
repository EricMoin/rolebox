/** Preserve an explicit empty list to distinguish it from the preset defaults. */
export function roleToolPreloadField(
  raw: unknown,
  roleName: string,
  warn: (message: string) => void,
): { tool_preload?: string[] } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length > 32 ||
    !raw.every((name): name is string => typeof name === "string" && /^[^\s*]+$/u.test(name))) {
    warn(`Ignoring tool_preload for "${roleName}": expected a list of at most 32 exact tool names`);
    return {};
  }
  return { tool_preload: [...new Set(raw)] };
}
