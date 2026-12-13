/**
 * OC-P2 core-boundary regressions.
 *
 * P2-1 timestamp lower bound shared by write/read boundaries; P2-2 single-read
 * natural-completion credential; P2-4 normalizeProposal no longer freezes the
 * caller's data; P2-5 throwing acceptedEvents is a structured unreadable
 * answer; P2-8 malformed effect elements and attemptIds are refused rather
 * than throwing a TypeError; P2-9 readArtifact reads through one bounded fd.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import type { AcceptanceLedgerTx } from "../../../src/graph/ledger/types.ts";
import {
  validateSubmission,
  type AcceptanceRequest,
} from "../../../src/graph/outcome/acceptance.ts";
import {
  OutcomeGraphRuntime,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/runtime.ts";
import { readNaturalCompletionDelivery } from "../../../src/graph/outcome/natural-completion.ts";
import {
  normalizeProposal,
  proposalDigest,
} from "../../../src/graph/outcome/proposal.ts";
import {
  acceptedResultReaderOf,
  assembleDownstreamInput,
} from "../../../src/graph/outcome/inputs.ts";
import {
  ARTIFACT_READ_MAX_BYTES,
  createValidatorRegistry,
  readArtifact,
} from "../../../src/graph/outcome/validators.ts";
import type { GraphDeclarationV3 as Declaration } from "../../../src/graph/compiler/declaration-v3.ts";
import { testHostCredentialIsolation } from "../helpers/credential-isolation.ts";
import { removeTempTree, removeTempTrees } from "../helpers/temp-dirs.ts";

const NOW = 1_700_000_000_000;
const roots: string[] = [];
afterEach(() => {
  removeTempTrees(roots);
});

function singleNodeDeclaration(): Declaration {
  return {
    version: 3,
    name: "graph.oc-p2-core",
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Work.",
        outcomes: [{ id: "done" }],
        completion: { mode: "explicit" },
      },
    ],
    edges: [],
  };
}

function singlePlan() {
  return buildDeclaredOutcomeGraph({ declaration: singleNodeDeclaration() }).plan;
}

function requestFor(plan: ReturnType<typeof singlePlan>, root: string): AcceptanceRequest {
  return {
    plan,
    submittedPlanRevision: plan.planRevision,
    identity: {
      graphId: plan.graphId,
      attemptId: "work#1",
      submissionId: "submission-1",
    },
    proposal: { nodeId: "work", outcomeId: "done" },
    validators: createValidatorRegistry([]),
    artifactRoot: root,
    now: NOW,
  };
}

describe("OC-P2-1 — one non-negative epoch rule for writes and reads", () => {
  it("refuses a negative acceptance timestamp before any decision", () => {
    const plan = singlePlan();
    const result = validateSubmission({
      ...requestFor(plan, tmpdir()),
      now: -1,
    });
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") return;
    expect(result.refusals).toEqual([
      expect.objectContaining({ code: "invalid-timestamp", path: "$.now" }),
    ]);
  });

  it("refuses a negative runtime clock without persisting a state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-p2-epoch-"));
    roots.push(dir);
    const declared = buildDeclaredOutcomeGraph({ declaration: singleNodeDeclaration() });
    const ledger = await SqliteAcceptanceLedger.create(dir);
    try {
      const runtime = new OutcomeGraphRuntime({
        plan: declared.plan,
        ledger,
        dispatch: () => {},
        validators: createValidatorRegistry([]),
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: testHostCredentialIsolation(dir),
      });
      const started = runtime.start(-1);
      expect(started.kind).toBe("refused");
      if (started.kind !== "refused") return;
      expect(started.refusals.map((refusal) => refusal.code)).toEqual(["invalid-timestamp"]);
      expect(ledger.readGraphState(declared.plan.graphId)).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it("refuses a negative submit timestamp and leaves the dispatched state intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-p2-epoch-submit-"));
    roots.push(dir);
    const declared = buildDeclaredOutcomeGraph({ declaration: singleNodeDeclaration() });
    const ledger = await SqliteAcceptanceLedger.create(dir);
    const requests: OutcomeDispatchRequest[] = [];
    try {
      const runtime = new OutcomeGraphRuntime({
        plan: declared.plan,
        ledger,
        dispatch: (request) => {
          requests.push(request);
        },
        validators: createValidatorRegistry([]),
        artifactRoot: dir,
        clock: () => NOW,
        credentialIsolation: testHostCredentialIsolation(dir),
      });
      expect(runtime.start(NOW).kind).toBe("started");
      const credential = requests[0]?.credential;
      expect(credential).toBeDefined();
      const before = runtime.state();
      const refused = runtime.submit(
        { nodeId: "work", outcomeId: "done", credential: credential! },
        -1,
      );
      expect(refused.kind).toBe("refused");
      if (refused.kind !== "refused") return;
      expect(refused.refusals.map((refusal) => refusal.code)).toEqual(["invalid-timestamp"]);
      expect(runtime.state()).toEqual(before);
    } finally {
      ledger.close();
    }
  });
});

describe("OC-P2-2 — natural-completion delivery reads credential exactly once", () => {
  it("uses the single snapshot read even when an accessor changes its answer", () => {
    let reads = 0;
    const record = {
      nodeId: "work",
      attemptId: "work#1",
      get credential() {
        reads += 1;
        return reads === 1 ? "issued-credential" : 42;
      },
    };
    const reading = readNaturalCompletionDelivery(record);
    expect(reads).toBe(1);
    expect(reading.kind).toBe("ok");
    if (reading.kind !== "ok") return;
    expect(reading.delivery.credential).toBe("issued-credential");
  });
});

describe("OC-P2-4 — normalizeProposal clones data instead of freezing caller input", () => {
  it("freezes its own deep copy and leaves the caller's data mutable", () => {
    const data = { nested: { list: [1, 2, 3] } };
    const proposal = { nodeId: "work", outcomeId: "done", data };
    const normalized = normalizeProposal(proposal);
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(Object.isFrozen(normalized.data)).toBe(true);
    const copy = normalized.data as typeof data;
    expect(Object.isFrozen(copy.nested)).toBe(true);
    expect(Object.isFrozen(copy.nested.list)).toBe(true);
    // The caller's tree is NOT touched.
    expect(Object.isFrozen(data)).toBe(false);
    expect(Object.isFrozen(data.nested)).toBe(false);
    expect(Object.isFrozen(data.nested.list)).toBe(false);
    data.nested.list.push(4);
    expect(copy.nested.list).toEqual([1, 2, 3]);
    // Normalizing the canonical form is idempotent.
    const again = normalizeProposal(normalized);
    expect(again).toEqual(normalized);
    expect(proposalDigest(again)).toBe(proposalDigest(normalized));
  });

  it("does not freeze caller input even when the payload is unrepresentable", () => {
    const data: Record<string, unknown> = { probe: () => 1 };
    expect(() =>
      proposalDigest({ nodeId: "work", outcomeId: "done", data }),
    ).toThrow(/contract-digest/);
    expect(Object.isFrozen(data)).toBe(false);
    data.kept = true;
    expect(data.kept).toBe(true);
  });

  it("does not invoke accessors while copying and still rejects them as unrepresentable", () => {
    let reads = 0;
    const data: Record<string, unknown> = {};
    Object.defineProperty(data, "x", {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    const normalized = normalizeProposal({ nodeId: "work", outcomeId: "done", data });
    expect(reads).toBe(0);
    expect(Object.isFrozen(normalized.data)).toBe(true);
    expect(() =>
      proposalDigest({ nodeId: "work", outcomeId: "done", data }),
    ).toThrow(/contract-digest/);
    expect(Object.isFrozen(data)).toBe(false);
  });
});

describe("OC-P2-5 — acceptedResultReaderOf is TOTAL over a throwing acceptedEvents read", () => {
  it("answers unreadable instead of throwing out of the input assembler", () => {
    const tx = {
      acceptedEvents(): readonly never[] {
        throw new Error("accepted-events exploded");
      },
      readAcceptedResult: (): undefined => undefined,
    } as unknown as AcceptanceLedgerTx;
    const reading = acceptedResultReaderOf("graph.oc-p2", tx)("work#1");
    expect(reading.kind).toBe("unreadable");
    if (reading.kind !== "unreadable") return;
    expect(reading.reason).toContain("accepted events");
    expect(reading.reason).toContain("accepted-events exploded");
    const assembled = assembleDownstreamInput(
      [{ from: "work", outcome: "done" }],
      () => "work#1",
      acceptedResultReaderOf("graph.oc-p2", tx),
      [],
    );
    expect(assembled.kind).toBe("blocked");
    if (assembled.kind !== "blocked") return;
    expect(assembled.refusals[0]?.code).toBe("input-result-unreadable");
  });
});

describe("OC-P2-8 — malformed effects are structured refusals, never TypeErrors", () => {
  it.each([
    { name: "a null effect element", effects: [null], path: "$.effects[0]" },
    { name: "a numeric effect element", effects: [7], path: "$.effects[0]" },
    {
      name: "a non-string attemptId",
      effects: [{ effectId: "e1", kind: "dispatch", payload: null, attemptId: 7 }],
      path: "$.effects[0].attemptId",
    },
    {
      name: "an empty attemptId",
      effects: [{ effectId: "e1", kind: "dispatch", payload: null, attemptId: "" }],
      path: "$.effects[0].attemptId",
    },
  ])("refuses $name", ({ effects, path }) => {
    const plan = singlePlan();
    const result = validateSubmission({
      ...requestFor(plan, tmpdir()),
      effects: effects as unknown as AcceptanceRequest["effects"],
    });
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") return;
    expect(result.refusals).toContainEqual(
      expect.objectContaining({ code: "malformed-effect", path }),
    );
  });
});

describe("OC-P2-9 — readArtifact bounds and fd-based read", () => {
  it("reads a regular artifact once and reports its bytes and size", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-p2-artifact-"));
    roots.push(root);
    mkdirSync(join(root, "evidence"), { recursive: true });
    const bytes = Buffer.from("bounded artifact bytes", "utf8");
    writeFileSync(join(root, "evidence", "report.txt"), bytes);
    const reading = readArtifact(root, "evidence/report.txt");
    expect(reading.kind).toBe("read");
    if (reading.kind !== "read") return;
    expect(reading.bytes.equals(bytes)).toBe(true);
    expect(reading.evidence.size).toBe(bytes.length);
    expect(reading.evidence.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses an artifact over the size limit without reading it", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-p2-artifact-big-"));
    roots.push(root);
    const path = join(root, "huge.bin");
    writeFileSync(path, "");
    truncateSync(path, ARTIFACT_READ_MAX_BYTES + 1);
    const reading = readArtifact(root, "huge.bin");
    expect(reading.kind).toBe("problem");
    if (reading.kind !== "problem") return;
    expect(reading.reason).toContain(String(ARTIFACT_READ_MAX_BYTES));
  });

  it("still refuses directories and symlinks escaping the root", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-p2-artifact-escape-"));
    roots.push(root);
    mkdirSync(join(root, "evidence"), { recursive: true });
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside");
    const artifactRoot = join(root, "artifacts");
    mkdirSync(artifactRoot, { recursive: true });
    symlinkSync(outside, join(artifactRoot, "link.txt"));
    expect(readArtifact(artifactRoot, "link.txt").kind).toBe("problem");
    expect(readArtifact(artifactRoot, ".").kind).toBe("problem");
  });
});
