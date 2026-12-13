import { expect, it } from "vitest";
import {
  createApprovalPolicy,
  readApprovalGrant,
  APPROVAL_POLICY_ENV,
} from "../../src/graph/policy/approval-policy.ts";
import { assembleHostCapabilities } from "../../src/graph/policy/acceptance-primitives.ts";
import { compileGraph } from "../../src/graph/compiler/compile.ts";

const config = {
  id: "trusted.approval", revision: "1",
  rules: [{ graphId: "graph", nodeId: "work", approverSessions: ["reviewer", "requester"] }],
};

it("defaults to independent review and refuses unqualified or self nominated sessions", () => {
  const policy = createApprovalPolicy(config);
  expect(policy.authorize("graph", "work", "requester", "requester")).toBeUndefined();
  expect(policy.authorize("graph", "work", "requester", "worker")).toBeUndefined();
  expect(policy.authorize("other", "work", "requester", "reviewer")).toBeUndefined();
  expect(policy.authorize("graph", "other", "requester", "reviewer")).toBeUndefined();
  expect(policy.authorize("graph", "work", "requester", "reviewer")).toMatchObject({
    policyId: config.id, revision: "1", mode: "independent-review",
  });
});

it("allows self confirmation only when the host explicitly chooses that mode", () => {
  const policy = createApprovalPolicy({ ...config, rules: [{ ...config.rules[0], mode: "operator-confirmation" }] });
  expect(policy.authorize("graph", "work", "requester", "requester")?.mode).toBe("operator-confirmation");
});

it("pins policy contents and detaches configuration from the caller", () => {
  const mutable = structuredClone(config);
  const policy = createApprovalPolicy(mutable);
  const grant = policy.authorize("graph", "work", "requester", "reviewer");
  mutable.rules[0]!.approverSessions.push("worker");
  expect(policy.authorize("graph", "work", "requester", "worker")).toBeUndefined();
  const changed = createApprovalPolicy(mutable).authorize("graph", "work", "requester", "reviewer");
  expect(changed?.digest).not.toBe(grant?.digest);
  expect(() => createApprovalPolicy({ ...config, rules: [...config.rules, ...config.rules] })).toThrow("ambiguous");
});

it("reports approval policy and grant diagnostics by target and field", () => {
  expect(() => createApprovalPolicy("nope")).toThrow(/approval policy must be an object/);
  expect(() => createApprovalPolicy({ revision: "1", rules: [] })).toThrow(
    /approval policy is missing required field "id"/,
  );
  expect(() => createApprovalPolicy({ ...config, id: " " })).toThrow(
    /approval policy\.id must be a non-blank string/,
  );
  expect(() => createApprovalPolicy({ ...config, extra: true })).toThrow(
    /approval policy has unknown field "extra"/,
  );
  expect(() =>
    createApprovalPolicy({
      ...config,
      rules: [{ graphId: "graph", nodeId: "work" }],
    }),
  ).toThrow(/approval policy\.rules\[0\] is missing required field "approverSessions"/);
  expect(() =>
    createApprovalPolicy({
      ...config,
      rules: [{ graphId: " ", nodeId: "work", approverSessions: ["reviewer"] }],
    }),
  ).toThrow(/approval policy\.rules\[0\]\.graphId must be a non-blank string/);

  const grant = {
    policyId: "trusted.approval",
    revision: "1",
    digest: "digest",
    mode: "independent-review",
  };
  expect(readApprovalGrant(grant)).toEqual(grant);
  expect(() => readApprovalGrant([])).toThrow(/approval grant must be an object/);
  expect(() => readApprovalGrant({ ...grant, policyId: "" })).toThrow(
    /approval grant\.policyId must be a non-blank string/,
  );
  expect(() => readApprovalGrant({ ...grant, extra: true })).toThrow(
    /approval grant has unknown field "extra"/,
  );
  expect(() => readApprovalGrant({ ...grant, mode: "bogus" })).toThrow(
    /approval grant\.mode has unknown approval mode/,
  );
});

it("the shipped assembly blocks approval contracts at compilation until the policy is installed", () => {
  const declaration = { version: 3, name: "graph", nodes: [{ id: "work", agent: "worker", prompt: "Work", outcomes: [{ id: "done", acceptance: [{ validator: "principal-approval", version: 1 }] }] }], edges: [] };
  const compile = (env: Record<string, string>) => {
    const assembly = assembleHostCapabilities({ artifactRoot: "/unused", storeRoot: "/unused", env });
    return { assembly, result: compileGraph(declaration, { supportedValidators: assembly.capabilities.validators.map(({ id, version }) => ({ validator: id, version })), acceptanceCapabilities: assembly.capabilities }) };
  };
  const missing = compile({});
  expect(missing.result.ok).toBe(true);
  if (!missing.result.ok) throw new Error("expected draft");
  expect(missing.result.plan.executability.kind).toBe("draft");
  const malformed = compile({ [APPROVAL_POLICY_ENV]: "{}" });
  expect(malformed.assembly.approvalPolicy).toBeUndefined();
  expect(malformed.assembly.approvalPolicyIssues).toHaveLength(1);
  const installed = compile({ [APPROVAL_POLICY_ENV]: JSON.stringify(config) });
  expect(installed.result.ok).toBe(true);
  if (!installed.result.ok) throw new Error("expected executable");
  expect(installed.result.plan.executability.kind).toBe("executable");
});
