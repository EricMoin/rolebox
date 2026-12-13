/**
 * Function-name validation shared by the loader and resolver.
 *
 * A function name becomes `{dir}/{name}.md`, so it must be one safe path
 * component: no separators, no leading dot / traversal segment, no NUL or
 * whitespace. Activation syntax only accepts lowercase names, but configs may
 * declare mixed-case names, which are still safe single components.
 */
const FUNCTION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_FUNCTION_NAME_LENGTH = 200;

export function isValidFunctionName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_FUNCTION_NAME_LENGTH &&
    FUNCTION_NAME_RE.test(value) &&
    value !== "." &&
    value !== ".."
  );
}
