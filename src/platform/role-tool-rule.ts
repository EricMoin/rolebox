/**
 * Shared per-role tool-name policy evaluation used by every host that enforces
 * `role.config.tools` at execution time.
 *
 * Tool names arrive from the host exactly as registered. A role may write
 * either the host name (`bash`, `web_fetch`) or a common capitalized host alias
 * (`Bash`, `WebFetch`). Precedence is: the literal registered name (when the
 * host supplied a collision-renamed canonical name, an explicit `false` on the
 * registered name still denies), the canonical name, its known alias, then the
 * LONGEST matching trailing-`*` pattern.
 *
 * `undefined` means the map states no rule for this tool; each host leaves
 * that decision to its own tool policy or host permission.
 */

const nativeToolAliases = new Map(Object.entries({
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  glob: "Glob",
  grep: "Grep",
  apply_patch: "ApplyPatch",
  read_image: "ReadImage",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
}));

/** An absent rule leaves the decision to the host and other per-tool policies. */
export function roleToolRule(
  policy: Readonly<Record<string, boolean>> | undefined,
  name: string,
  canonicalName = name,
): boolean | undefined {
  if (!policy) return undefined;
  if (name !== canonicalName && policy[name] === false) return false;
  if (Object.hasOwn(policy, canonicalName)) return policy[canonicalName];
  const alias = nativeToolAliases.get(canonicalName);
  if (alias && Object.hasOwn(policy, alias)) return policy[alias];
  const pattern = Object.keys(policy)
    .filter(key => key.endsWith("*") && canonicalName.startsWith(key.slice(0, -1)))
    .sort((a, b) => b.length - a.length)[0];
  return pattern === undefined ? undefined : policy[pattern];
}
