/**
 * Shared wildcard tool-policy evaluation for role `tools:` maps.
 *
 * Tools are allowed by default. An exact rule takes precedence over the
 * longest matching trailing-`*` pattern. Only a literal boolean `true` grants a
 * tool; any other value — including a malformed string from YAML — denies it,
 * so every family (browse, computer, memory, ...) makes the same decision for
 * the same map.
 */
export function roleToolGranted(
  tools: Readonly<Record<string, boolean>> | undefined,
  toolName: string,
): boolean {
  if (tools === undefined) return true;
  if (Object.hasOwn(tools, toolName)) return tools[toolName] === true;
  const match = Object.keys(tools)
    .filter(pattern => pattern.endsWith("*") && toolName.startsWith(pattern.slice(0, -1)))
    .sort((a, b) => b.length - a.length)[0];
  return match === undefined || tools[match] === true;
}

export function roleToolGrantHint(toolName: string): string {
  return `remove the disabling rule or set "${toolName}: true" in the role's role.yaml tools: map`;
}
