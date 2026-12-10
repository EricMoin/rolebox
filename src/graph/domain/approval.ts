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
  const grant = record(value);
  exactKeys(grant, ["policyId", "revision", "digest", "mode"]);
  if (grant.mode !== "independent-review" && grant.mode !== "operator-confirmation") {
    throw new Error("unknown approval mode");
  }
  return Object.freeze({
    policyId: identifier(grant.policyId),
    revision: identifier(grant.revision),
    digest: identifier(grant.digest),
    mode: grant.mode,
  });
}

export function identifier(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("approval policy identifier must be non-empty");
  }
  return value;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("approval policy must be an object");
  }
  return value as Record<string, unknown>;
}

export function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error("unknown approval policy field");
  }
}
