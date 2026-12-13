import { describeValue } from "./reading.ts";

// ── Approval grant records (store/ledger leaf) ──────────────────────────────

export type ApprovalMode = "independent-review" | "operator-confirmation";

export interface ApprovalGrant {
  readonly policyId: string;
  readonly revision: string;
  readonly digest: string;
  readonly mode: ApprovalMode;
}

/** Read one persisted approval grant without trusting its shape. */
export function readApprovalGrant(value: unknown): ApprovalGrant {
  const grant = record(value, "approval grant");
  exactKeys(grant, ["policyId", "revision", "digest", "mode"], "approval grant");
  const mode = grant.mode;
  if (mode !== "independent-review" && mode !== "operator-confirmation") {
    throw new Error(
      "approval grant.mode has unknown approval mode " + describeValue(mode) +
      ", not independent-review or operator-confirmation",
    );
  }
  return Object.freeze({
    policyId: identifier(grant.policyId, "approval grant.policyId"),
    revision: identifier(grant.revision, "approval grant.revision"),
    digest: identifier(grant.digest, "approval grant.digest"),
    mode,
  });
}

export function identifier(
  value: unknown,
  field = "approval policy identifier",
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      field + " must be a non-blank string, received " + describeValue(value),
    );
  }
  return value;
}

export function record(
  value: unknown,
  target = "approval policy",
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(target + " must be an object, received " + describeValue(value));
  }
  return value as Record<string, unknown>;
}

export function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  target = "approval policy",
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new Error(target + " has unknown field " + JSON.stringify(unknown));
  }
}
