import { describe, expect, it } from "vitest";

import {
  COMPLETION_POLICY_AUTHORIZATION_ENV,
  loadGraphCompletionPolicies,
} from "../../src/graph/policy/declarations.ts";

const HOST_POLICY_ID = "p2a.host-completion-policy";
const HOST_POLICY_BODY = {
  version: 1,
  default: "ungranted",
  rules: [{ graphId: "g", nodeId: "n", outcome: "o", decision: "allow" }],
} as const;

function authorizationEnv(document: unknown): Record<string, string> {
  return { [COMPLETION_POLICY_AUTHORIZATION_ENV]: JSON.stringify(document) };
}

describe("P2-2 — a wrongly-shaped configuration field fails closed", () => {
  it("does not authorize a scalar authorize value even when it names a shipped revision", () => {
    const result = loadGraphCompletionPolicies(
      authorizationEnv({ authorize: "rolebox.graph.completion@1" }),
    );
    expect(result.registry.policies).toEqual([]);
    expect(result.authorized).toEqual([]);
    expect(
      result.issues.some((issue) => issue.kind === "malformed-authorization"),
    ).toBe(true);
  });

  it("does not install a scalar declare value and reports the malformed catalog entry", () => {
    const result = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: { id: HOST_POLICY_ID, revision: "1", body: HOST_POLICY_BODY },
        authorize: [`${HOST_POLICY_ID}@1`],
      }),
    );
    expect(result.registry.policies).toEqual([]);
    expect(result.authorized).toEqual([]);
    expect(
      result.issues.some((issue) => issue.kind === "malformed-catalog-entry"),
    ).toBe(true);
  });

  it("does not install or authorize a declared policy when authorize is not an array", () => {
    const result = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: [{ id: HOST_POLICY_ID, revision: "1", body: HOST_POLICY_BODY }],
        authorize: `${HOST_POLICY_ID}@1`,
      }),
    );
    expect(result.registry.policies).toEqual([]);
    expect(result.authorized).toEqual([]);
    expect(
      result.issues.some((issue) => issue.kind === "malformed-authorization"),
    ).toBe(true);
  });

  it("still installs an independently authorized shipped policy when only declare is malformed", () => {
    const result = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: "not-an-array",
        authorize: ["rolebox.graph.completion@1"],
      }),
    );
    expect(
      result.issues.some((issue) => issue.kind === "malformed-catalog-entry"),
    ).toBe(true);
    expect(result.registry.policies).toHaveLength(1);
    expect(result.registry.policies[0]?.ref.id).toBe("rolebox.graph.completion");
    expect(result.registry.policies[0]?.ref.revision).toBe("1");
    expect(result.authorized).toEqual([result.registry.policies[0]?.ref]);
  });
});

describe("P2-3 — authorized names only what was actually installed", () => {
  it("omits an authorized ref whose declaration body is malformed", () => {
    const result = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: [{ id: HOST_POLICY_ID, revision: "1", body: { nope: true } }],
        authorize: [`${HOST_POLICY_ID}@1`],
      }),
    );
    expect(result.registry.policies).toEqual([]);
    expect(result.authorized).toEqual([]);
    expect(result.issues.some((issue) => issue.kind === "malformed-policy")).toBe(
      true,
    );
  });

  it("reports the installed refs for a valid authorized declaration", () => {
    const result = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: [{ id: HOST_POLICY_ID, revision: "1", body: HOST_POLICY_BODY }],
        authorize: [`${HOST_POLICY_ID}@1`],
      }),
    );
    expect(result.registry.policies).toHaveLength(1);
    expect(result.authorized).toHaveLength(1);
    expect(result.authorized[0]).toEqual(result.registry.policies[0]?.ref);
    expect(result.authorized[0]?.id).toBe(HOST_POLICY_ID);
    expect(
      result.issues.some(
        (issue) =>
          issue.kind === "malformed-catalog-entry" ||
          issue.kind === "malformed-authorization" ||
          issue.kind === "malformed-policy" ||
          issue.kind === "digest-mismatch",
      ),
    ).toBe(false);
  });
});

describe("P3-23 — authorization token splitting matches the last @", () => {
  it("splits id@revision on the last @ and reports that rule in malformed-token diagnostics", () => {
    const policyId = "p2a.host@policy";
    const result = loadGraphCompletionPolicies(
      authorizationEnv({
        declare: [{ id: policyId, revision: "1", body: HOST_POLICY_BODY }],
        authorize: [`${policyId}@1`],
      }),
    );
    expect(result.registry.policies).toHaveLength(1);
    expect(result.authorized).toEqual([result.registry.policies[0]?.ref]);

    const malformed = loadGraphCompletionPolicies(
      authorizationEnv({ authorize: ["missing-separator"] }),
    );
    const issue = malformed.issues.find(
      (entry) => entry.kind === "malformed-authorization",
    );
    expect(issue?.kind === "malformed-authorization" ? issue.message : "").toContain(
      "last @",
    );
  });
});
