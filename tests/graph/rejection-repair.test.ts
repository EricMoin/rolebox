/**
 * GE-04 — a rejected decision is superseded by a later accepted decision for
 * the identical submission content while no accepted event exists, so repairs
 * of external facts (artifact bytes, command exit, schema answer) work through
 * resubmission of the SAME proposal.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTempTrees } from "./helpers/temp-dirs.ts";
import { testHostCredentialIsolation } from "./helpers/credential-isolation.ts";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";
import { buildDeclaredOutcomeGraph } from "../../src/graph/tools/declare-graph.ts";
import { SqliteAcceptanceLedger } from "../../src/graph/ledger/sqlite-ledger.ts";
import { OutcomeGraphRuntime } from "../../src/graph/outcome/runtime.ts";
import {
  createArtifactReferenceValidator,
  createValidatorRegistry,
  type AcceptanceCapabilitySet,
  type ValidatorRegistry,
} from "../../src/graph/outcome/validators.ts";
import {
  createCommandExitValidator,
  createSchemaValidator,
} from "../../src/graph/policy/acceptance-primitives.ts";

const NOW = 1_700_000_000_000;
const tempDirs: string[] = [];
afterEach(() => removeTempTrees(tempDirs));

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function capabilitiesOf(
  validators: ValidatorRegistry,
  extra: Omit<AcceptanceCapabilitySet, "validators">,
): AcceptanceCapabilitySet {
  return { validators: validators.keys, ...extra };
}

function graphWithOutcome(options: {
  readonly name: string;
  readonly acceptance: { validator: string; version: number }[];
  readonly data?: { schema: string; version: number };
}): GraphDeclarationV3 {
  return {
    version: 3,
    name: options.name,
    nodes: [
      {
        id: "work",
        agent: "a.work",
        prompt: "work",
        outcomes: [
          {
            id: "done",
            ...(options.data === undefined ? {} : { data: options.data }),
            acceptance: options.acceptance,
          },
        ],
      },
    ],
    edges: [],
  };
}

async function openFixture(input: {
  readonly dir: string;
  readonly declaration: GraphDeclarationV3;
  readonly validators: ValidatorRegistry;
  readonly capabilities: AcceptanceCapabilitySet;
}) {
  const declared = buildDeclaredOutcomeGraph({
    declaration: input.declaration,
    installedValidators: input.validators,
    installedAcceptanceCapabilities: input.capabilities,
  });
  const ledger = await SqliteAcceptanceLedger.create(input.dir);
  const runtime = new OutcomeGraphRuntime({
    plan: declared.plan,
    ledger,
    dispatch: () => {},
    validators: input.validators,
    artifactRoot: input.dir,
    credentialIsolation: testHostCredentialIsolation(input.dir),
    clock: () => NOW,
    mintCredential: (binding) => "credential:" + binding.attemptId,
  });
  const started = runtime.start(NOW);
  if (started.kind !== "started") throw new Error("fixture: start refused");
  const credential = started.dispatched[0]?.credential;
  if (credential === undefined) throw new Error("fixture: no dispatch");
  return { ledger, runtime, proposal: { nodeId: "work", outcomeId: "done", credential } };
}

describe("rejected receipt supersession (GE-04)", () => {
  it("accepts an identical schema-gated resubmission after the schema answer is repaired", async () => {
    const dir = makeTmpDir("rejection-repair-schema-");
    const flagPath = join(dir, "schema.flag");
    writeFileSync(flagPath, "fail");
    const validators = createValidatorRegistry([
      {
        id: "schema",
        version: 1,
        implementation: createSchemaValidator([
          {
            schema: "repair.schema",
            version: 1,
            validate: (data) => {
              if (
                readFileSync(flagPath, "utf8") === "pass" &&
                typeof data === "object" &&
                data !== null &&
                !Array.isArray(data)
              ) {
                return { kind: "valid" };
              }
              return { kind: "invalid", reason: "external schema flag is fail" };
            },
          },
        ]),
      },
    ]);
    const declaration = graphWithOutcome({
      name: "graph.repair-schema",
      data: { schema: "repair.schema", version: 1 },
      acceptance: [{ validator: "schema", version: 1 }],
    });
    const { ledger, runtime, proposal } = await openFixture({
      dir,
      declaration,
      validators,
      capabilities: capabilitiesOf(validators, {
        schemas: [{ schema: "repair.schema", version: 1 }],
        commandMappings: [],
      }),
    });
    try {
      const fullProposal = { ...proposal, data: { n: 1 } };
      const first = runtime.submit(fullProposal, NOW + 1);
      expect(first.kind).toBe("rejected");
      if (first.kind !== "rejected") return;
      expect(first.replayed).toBe(false);

      writeFileSync(flagPath, "pass");
      const repaired = runtime.submit(fullProposal, NOW + 2);
      expect(repaired.kind).toBe("accepted");
      if (repaired.kind !== "accepted") return;
      expect(repaired.replayed).toBe(false);
      expect(repaired.receipt.decision).toBe("accepted");
      expect(repaired.receipt.submissionId).toBe(first.receipt.submissionId);
      expect(ledger.acceptedEvents(declaration.name)).toHaveLength(1);

      const replay = runtime.submit(fullProposal, NOW + 3);
      expect(replay.kind).toBe("accepted");
      if (replay.kind !== "accepted") return;
      expect(replay.replayed).toBe(true);
      expect(ledger.acceptedEvents(declaration.name)).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it("accepts an identical artifact-gated resubmission after the artifact appears", async () => {
    const dir = makeTmpDir("rejection-repair-artifact-");
    const validators = createValidatorRegistry([
      {
        id: "artifact-reference",
        version: 1,
        implementation: createArtifactReferenceValidator({
          artifactStoreRoot: join(dir, "artifact-store"),
        }),
      },
    ]);
    const declaration = graphWithOutcome({
      name: "graph.repair-artifact",
      acceptance: [{ validator: "artifact-reference", version: 1 }],
    });
    const { ledger, runtime, proposal } = await openFixture({
      dir,
      declaration,
      validators,
      capabilities: capabilitiesOf(validators, { schemas: [], commandMappings: [] }),
    });
    try {
      const fullProposal = { ...proposal, evidenceRefs: ["report.txt"] };
      const first = runtime.submit(fullProposal, NOW + 1);
      expect(first.kind).toBe("rejected");

      writeFileSync(join(dir, "report.txt"), "the repaired artifact");
      const repaired = runtime.submit(fullProposal, NOW + 2);
      expect(repaired.kind).toBe("accepted");
      if (repaired.kind !== "accepted") return;
      expect(repaired.receipt.decision).toBe("accepted");
      expect(ledger.acceptedEvents(declaration.name)).toHaveLength(1);

      const replay = runtime.submit(fullProposal, NOW + 3);
      expect(replay.kind).toBe("accepted");
      if (replay.kind !== "accepted") return;
      expect(replay.replayed).toBe(true);
      expect(ledger.acceptedEvents(declaration.name)).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it("accepts an identical command-exit-gated resubmission after the host command is repaired", async () => {
    const dir = makeTmpDir("rejection-repair-command-");
    const flagPath = join(dir, "command.flag");
    writeFileSync(flagPath, "fail");
    writeFileSync(join(dir, "report.txt"), "the command checks this revision");
    const script =
      "const fs = require('node:fs');" +
      "process.exit(fs.readFileSync(" + JSON.stringify(flagPath) + ", 'utf8') === 'pass' ? 0 : 1);";
    const declaration = graphWithOutcome({
      name: "graph.repair-command",
      acceptance: [{ validator: "command-exit", version: 1 }],
    });
    const validators = createValidatorRegistry([
      {
        id: "command-exit",
        version: 1,
        implementation: createCommandExitValidator({
          commands: [
            {
              graphId: declaration.name,
              nodeId: "work",
              outcome: "done",
              argv: [process.execPath, "-e", script],
              cwd: dir,
              timeoutMs: 10_000,
              expectExitCode: 0,
              artifactRefs: ["report.txt"],
            },
          ],
          artifactStoreRoot: join(dir, "artifact-store"),
        }),
      },
    ]);
    const { ledger, runtime, proposal } = await openFixture({
      dir,
      declaration,
      validators,
      capabilities: capabilitiesOf(validators, {
        schemas: [],
        commandMappings: [{ graphId: declaration.name, nodeId: "work", outcome: "done" }],
      }),
    });
    try {
      const first = runtime.submit(proposal, NOW + 1);
      expect(first.kind).toBe("rejected");

      writeFileSync(flagPath, "pass");
      const repaired = runtime.submit(proposal, NOW + 2);
      expect(repaired.kind).toBe("accepted");
      if (repaired.kind !== "accepted") return;
      expect(repaired.receipt.decision).toBe("accepted");
      expect(ledger.acceptedEvents(declaration.name)).toHaveLength(1);

      const replay = runtime.submit(proposal, NOW + 3);
      expect(replay.kind).toBe("accepted");
      if (replay.kind !== "accepted") return;
      expect(replay.replayed).toBe(true);
      expect(ledger.acceptedEvents(declaration.name)).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });
});
