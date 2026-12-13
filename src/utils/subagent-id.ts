/**
 * The canonical child-name spelling used in hierarchical role IDs and generated
 * skill entry names. This is an identifier fragment, not a filesystem-safe slug:
 * it preserves `/`, `\`, `..` and leading dots, so path consumers must confine
 * or validate it separately.
 */
export function subagentIdSlug(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "-");
}
