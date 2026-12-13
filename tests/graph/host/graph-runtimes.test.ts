import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDeclaredOutcomeGraph, persistDeclaredGraph } from "../../../src/graph/tools/declare-graph.ts";
import { OutcomeHost } from "../../../src/graph/host/outcome-host.ts";
import { HostGraphRuntimes } from "../../../src/graph/host/graph-runtimes.ts";
import { SqliteAcceptanceLedger } from "../../../src/graph/ledger/sqlite-ledger.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/runtime.ts";
import { EMPTY_VALIDATORS, NOW, PLAIN_GRAPH_ID, plainDeclaration } from "../helpers/host-graph-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runtimeFixture() {
  const root = mkdtempSync(join(tmpdir(), "host-runtime-"));
  roots.push(root);
  persistDeclaredGraph(buildDeclaredOutcomeGraph({ declaration: plainDeclaration() }), root);
  const options = { validators: EMPTY_VALIDATORS, artifactRoot: root, clock: () => NOW };
  return { root, options, runtimes: new HostGraphRuntimes(root, options) };
}

describe("host runtime lifecycle", () => {
  it("shares concurrent opens and releases the ledger synchronously on close", async () => {
    const { runtimes } = runtimeFixture();
    try {
      const [first, second] = await Promise.all([
        runtimes.get(PLAIN_GRAPH_ID), runtimes.get(PLAIN_GRAPH_ID),
      ]);
      expect(first).toBe(second);
      runtimes.close();
      expect(() => first.ledger.readGraphState(PLAIN_GRAPH_ID)).toThrow("closed");
      await expect(runtimes.get(PLAIN_GRAPH_ID)).rejects.toThrow("closed");
    } finally {
      runtimes.close();
    }
  });

  it("releases a ledger that finishes opening after close", async () => {
    const { root, runtimes } = runtimeFixture();
    const ledger = await SqliteAcceptanceLedger.create(root);
    const create = vi.spyOn(SqliteAcceptanceLedger, "create").mockResolvedValue(ledger);
    try {
      const pending = runtimes.get(PLAIN_GRAPH_ID);
      runtimes.close();
      await expect(pending).rejects.toThrow("closed");
      expect(() => ledger.readGraphState(PLAIN_GRAPH_ID)).toThrow("closed");
    } finally {
      create.mockRestore();
      ledger.close();
      runtimes.close();
    }
  });

  it("releases the ledger when runtime construction fails", async () => {
    const { root, options, runtimes } = runtimeFixture();
    const ledger = await SqliteAcceptanceLedger.create(root);
    const create = vi.spyOn(SqliteAcceptanceLedger, "create").mockResolvedValue(ledger);
    Object.defineProperty(options, "validators", {
      get: () => { throw new Error("capability unavailable"); },
    });
    try {
      await expect(runtimes.get(PLAIN_GRAPH_ID)).rejects.toThrow("capability unavailable");
      expect(() => ledger.readGraphState(PLAIN_GRAPH_ID)).toThrow("closed");
    } finally {
      create.mockRestore();
      ledger.close();
      runtimes.close();
    }
  });

  it("refuses a definition damaged while the first runtime is opening", async () => {
    const { root, runtimes } = runtimeFixture();
    const store = GraphStore.openFile(root);
    try {
      const pending = runtimes.get(PLAIN_GRAPH_ID);
      store.run(`UPDATE ${GRAPH_STORE_TABLES.definitions} SET declaration = '{}' WHERE graph_id = ?`, PLAIN_GRAPH_ID);
      await expect(pending).rejects.toThrow("no longer readable");
      expect(store.readGraphState(PLAIN_GRAPH_ID)).toBeUndefined();
    } finally {
      store.close();
      runtimes.close();
    }
  });

  it("opens a graph after an earlier missing-definition failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "host-runtime-"));
    roots.push(root);
    const deliveries: OutcomeDispatchRequest[] = [];
    const host = OutcomeHost.open({
      workspaceDir: root,
      storeRoot: root,
      validators: EMPTY_VALIDATORS,
      clock: () => NOW,
      deliver: (request) => { deliveries.push(request); },
    });
    try {
      await expect(host.startDeclaredGraph(PLAIN_GRAPH_ID)).rejects.toThrow("no readable stored definition");
      persistDeclaredGraph(buildDeclaredOutcomeGraph({ declaration: plainDeclaration() }), root);
      const started = await host.startDeclaredGraph(PLAIN_GRAPH_ID);
      expect(started.kind).toBe("started");
      expect(deliveries.map((request) => request.attemptId)).toEqual(["work#1"]);
    } finally {
      host.close();
    }
  });
});

describe("host runtime cache lifecycle", () => {
  it("reuses the opened runtime on cached access", async () => {
    const { runtimes } = runtimeFixture();
    try {
      const first = await runtimes.get(PLAIN_GRAPH_ID);
      const second = await runtimes.get(PLAIN_GRAPH_ID);
      expect(second).toBe(first);
      expect(second.runtime).toBe(first.runtime);
    } finally {
      runtimes.close();
    }
  });

  it("bounds cached runtimes and releases evicted ledger handles", async () => {
    const root = mkdtempSync(join(tmpdir(), "host-runtime-limit-"));
    roots.push(root);
    for (let i = 0; i < 3; i++) {
      persistDeclaredGraph(buildDeclaredOutcomeGraph({
        declaration: { ...plainDeclaration(), name: `graph.runtime.${i}` },
      }), root);
    }
    const runtimes = new HostGraphRuntimes(
      root,
      { validators: EMPTY_VALIDATORS, artifactRoot: root, clock: () => NOW },
      { maxOpen: 2 },
    );
    try {
      const first = await runtimes.get("graph.runtime.0");
      expect(runtimes.pinnedCount).toBe(1);
      // The completion bridge releases the runtime (not the entry wrapper).
      runtimes.release(first.runtime);
      expect(runtimes.pinnedCount).toBe(0);
      const second = await runtimes.get("graph.runtime.1");
      runtimes.release(second);
      const third = await runtimes.get("graph.runtime.2");
      expect(runtimes.size).toBe(3);
      runtimes.release(third);
      expect(runtimes.size).toBe(2);
      expect(() => first.ledger.readGraphState("graph.runtime.0")).toThrow("closed");
      expect(second).toBe(await runtimes.get("graph.runtime.1"));
    } finally {
      runtimes.close();
    }
    expect(runtimes.size).toBe(0);
  });

  it("isolates one runtime's close failure, closes the rest and aggregates the errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "host-runtime-close-failure-"));
    roots.push(root);
    for (const name of ["graph.runtime.0", "graph.runtime.1"]) {
      persistDeclaredGraph(buildDeclaredOutcomeGraph({
        declaration: { ...plainDeclaration(), name },
      }), root);
    }
    const runtimes = new HostGraphRuntimes(root, {
      validators: EMPTY_VALIDATORS,
      artifactRoot: root,
      clock: () => NOW,
    });
    const first = await runtimes.get("graph.runtime.0");
    const second = await runtimes.get("graph.runtime.1");
    runtimes.release(first);
    runtimes.release(second);
    const closeSpy = vi
      .spyOn(first.ledger, "close")
      .mockImplementation(() => {
        throw new Error("first ledger close failed");
      });
    try {
      let caught: unknown;
      try {
        runtimes.close();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as Error).message).toContain("first ledger close failed");
      expect(runtimes.size).toBe(0);
      expect(() => second.ledger.readGraphState("graph.runtime.1")).toThrow("closed");
      await expect(runtimes.get("graph.runtime.0")).rejects.toThrow("closed");
    } finally {
      closeSpy.mockRestore();
      try {
        first.ledger.close();
      } catch {
        // Already closed if a previous run closed it.
      }
      runtimes.close();
    }
  });
});
