import { errorText } from "../../utils/error-text.ts";
import { failed, issue, unsatisfiableJoinsOf } from "./compile-support.ts";
import { compileDeclaration } from "./compile-declaration.ts";
import type {
  CompileOptions,
  CompileResult,
} from "./compile-types.ts";

export type {
  CompileErrorCode,
  CompileWarningCode,
  CompileCode,
  CompileIssue,
  SupportedValidatorV3,
  CompileOptions,
  CompileResult,
} from "./compile-types.ts";

export { unsatisfiableJoinsOf };

// ── Compiler ────────────────────────────────────────────────────────────────

/**
 * Compile a v3 declaration into an immutable plan.
 */
export function compileGraph(
  declaration: unknown,
  options?: CompileOptions,
): CompileResult {
  try {
    return compileDeclaration(declaration, options);
  } catch (error) {
    // TOTALITY, not optimism: reading a declaration (or a hand-rolled registry)
    // can throw — an accessor that raises, a Proxy with a hostile trap — and
    // `compileGraph` is the boundary where "malformed input" is defined, so
    // that becomes a diagnostic rather than an escape into the caller. The
    // escaped value is untrusted too, so the diagnostic formatter below is
    // guarded on every read: reporting the failure must not raise one.
    return failed(
      [
        issue(
          "malformed-declaration",
          `compilation aborted while reading the declaration: ${errorText(error)}`,
          "$",
        ),
      ],
      [],
    );
  }
}
