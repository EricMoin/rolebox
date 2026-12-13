import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GraphStoreClosedError,
  GraphStoreFormatError,
} from "../../src/graph/store/errors.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { storeIdentityPath } from "../../src/graph/store/identity.ts";
import { loadGraphStoreSync } from "../../src/graph/store/load.ts";
import { graphStoreFilePath } from "../../src/graph/store/schema.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function initializedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "graph-read-snapshot-"));
  roots.push(root);
  GraphStore.openFile(root).close();
  return root;
}

function openReadOnlyPair(root: string): readonly [GraphStore, GraphStore] {
  const first = loadGraphStoreSync(root);
  const second = loadGraphStoreSync(root);
  if (first.kind !== "valid" || second.kind !== "valid") {
    throw new Error("fixture: the store did not load read-only");
  }
  return [first.value, second.value];
}

describe("GraphStore.readOnlySnapshot shared read-only connection lifecycle", () => {
  it("rolls back a callback failure without fencing the shared connection or dropping its registry entry", () => {
    const root = initializedRoot();
    const [first, second] = openReadOnlyPair(root);
    let third: GraphStore | undefined;
    try {
      const failure = new Error("callback failed");
      expect(() =>
        first.readOnlySnapshot(() => {
          throw failure;
        }),
      ).toThrow(failure);

      // Even a callback that throws a format-shaped error is the caller's own
      // failure, not evidence that the shared database was tampered with.
      const shaped = new GraphStoreFormatError(
        "store-identity",
        graphStoreFilePath(root),
        "callback-owned error",
        undefined,
        9,
      );
      expect(() =>
        first.readOnlySnapshot(() => {
          throw shaped;
        }),
      ).toThrow(shaped);

      expect(typeof first.readOnlySnapshot((revision) => revision)).toBe("string");
      expect(typeof second.readOnlySnapshot((revision) => revision)).toBe("string");

      // The registry still serves new read-only handles: they share the same
      // open connection rather than creating a second one.
      const loadedThird = loadGraphStoreSync(root);
      expect(loadedThird.kind).toBe("valid");
      if (loadedThird.kind !== "valid") throw new Error("fixture: third load failed");
      third = loadedThird.value;
      first.run("BEGIN");
      try {
        expect(() => third!.run("BEGIN")).toThrow(/within a transaction/);
      } finally {
        first.run("ROLLBACK");
      }
      expect(typeof third.readOnlySnapshot((revision) => revision)).toBe("string");
    } finally {
      third?.close();
      first.close();
      second.close();
    }
  });

  it("does not fence the shared connection when a closed handle calls readOnlySnapshot", () => {
    const root = initializedRoot();
    const [closedHandle, live] = openReadOnlyPair(root);
    let third: GraphStore | undefined;
    try {
      closedHandle.close();
      expect(() => closedHandle.readOnlySnapshot((revision) => revision)).toThrow(
        GraphStoreClosedError,
      );
      expect(typeof live.readOnlySnapshot((revision) => revision)).toBe("string");

      const loadedThird = loadGraphStoreSync(root);
      expect(loadedThird.kind).toBe("valid");
      if (loadedThird.kind !== "valid") throw new Error("fixture: third load failed");
      third = loadedThird.value;
      live.run("BEGIN");
      try {
        expect(() => third!.run("BEGIN")).toThrow(/within a transaction/);
      } finally {
        live.run("ROLLBACK");
      }
    } finally {
      third?.close();
      live.close();
    }
  });

  it("still fences the shared connection when the read snapshot detects tampering", () => {
    const root = initializedRoot();
    const [first, second] = openReadOnlyPair(root);
    const marker = storeIdentityPath(graphStoreFilePath(root));
    try {
      const tampered = "00000000-0000-4000-8000-000000000000";
      expect(() =>
        first.readOnlySnapshot(() => {
          writeFileSync(marker, JSON.stringify({ version: 1, storeId: tampered }) + "\n");
          return "tampered";
        }),
      ).toThrow(/identity binding has changed/);
      expect(() =>
        second.readOnlySnapshot((revision) => revision),
      ).toThrow(/changed outside a verified SQLite commit/);
    } finally {
      first.close();
      second.close();
    }
  });
});
