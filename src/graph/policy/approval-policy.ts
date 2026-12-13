import { compareText, describeValue } from "../domain/reading.ts";
import { contractDigest } from "../contracts/contract-definition.ts";
import {
  exactKeys,
  identifier,
  record,
  type ApprovalGrant,
} from "../domain/approval.ts";
export { readApprovalGrant } from "../domain/approval.ts";
export type { ApprovalGrant, ApprovalMode } from "../domain/approval.ts";

export const APPROVAL_POLICY_ENV = "ROLEBOX_GRAPH_APPROVAL_POLICY";
export interface ApprovalPolicy {
  readonly mappings: readonly { readonly graphId: string; readonly nodeId: string }[];
  authorize(graphId: string, nodeId: string, requester: string, approver: string): ApprovalGrant | undefined;
}

function requireFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  target: string,
): void {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      throw new Error(target + " is missing required field " + JSON.stringify(field));
    }
  }
}

/** Installed by the host. Tool requests can nominate a session, never a policy. */
export function createApprovalPolicy(value: unknown): ApprovalPolicy {
  const config = record(value, "approval policy");
  exactKeys(config, ["id", "revision", "rules"], "approval policy");
  requireFields(config, ["id", "revision", "rules"], "approval policy");
  const id = identifier(config.id, "approval policy.id");
  const revision = identifier(config.revision, "approval policy.revision");
  if (!Array.isArray(config.rules)) {
    throw new Error(
      "approval policy.rules must be an array of rule objects, received " +
      describeValue(config.rules),
    );
  }
  const rules = config.rules.map((raw, index) => {
    const path = "approval policy.rules[" + String(index) + "]";
    const rule = record(raw, path);
    exactKeys(rule, ["graphId", "nodeId", "approverSessions", "mode"], path);
    requireFields(rule, ["graphId", "nodeId", "approverSessions"], path);
    const graphId = identifier(rule.graphId, path + ".graphId");
    const nodeId = identifier(rule.nodeId, path + ".nodeId");
    if (!Array.isArray(rule.approverSessions) || rule.approverSessions.length === 0) {
      throw new Error(
        path + ".approverSessions must authorize at least one session per rule",
      );
    }
    const approverSessions = Object.freeze(
      [
        ...new Set(
          rule.approverSessions.map((session, sessionIndex) =>
            identifier(session, path + ".approverSessions[" + String(sessionIndex) + "]"),
          ),
        ),
      ].sort(),
    );
    const mode = rule.mode ?? "independent-review";
    if (mode !== "independent-review" && mode !== "operator-confirmation") {
      throw new Error(
        path + ".mode has unknown approval mode " + describeValue(mode) +
        ", not independent-review or operator-confirmation",
      );
    }
    return Object.freeze({ graphId, nodeId, approverSessions, mode });
  }).sort((a, b) => compareText(a.graphId, b.graphId) || compareText(a.nodeId, b.nodeId));
  const identities = new Set(rules.map((rule) => JSON.stringify([rule.graphId, rule.nodeId])));
  if (identities.size !== rules.length) throw new Error("ambiguous approval policy rules");
  const digest = contractDigest({ id, revision, rules });
  return Object.freeze({
    mappings: Object.freeze(rules.map(({ graphId, nodeId }) => Object.freeze({ graphId, nodeId }))),
    authorize(graphId: string, nodeId: string, requester: string, approver: string): ApprovalGrant | undefined {
      const rule = rules.find((entry) => entry.graphId === graphId && entry.nodeId === nodeId);
      if (!rule || !rule.approverSessions.includes(approver)) return undefined;
      if (rule.mode === "independent-review" && requester === approver) return undefined;
      return Object.freeze({ policyId: id, revision, digest, mode: rule.mode });
    },
  });
}
