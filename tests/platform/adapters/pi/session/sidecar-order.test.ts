/**
 * PI-P2-5: sidecar appends must be serialized per file so JSONL event order
 * survives asynchronous libuv completion ordering.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const appendState = vi.hoisted(() => {
  let releaseSlow!: () => void;
  const slowReleased = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let signalSlowEntered!: () => void;
  const slowEntered = new Promise<void>((resolve) => {
    signalSlowEntered = resolve;
  });
  return {
    inFlight: 0,
    maxInFlight: 0,
    started: [] as string[],
    slowReleased,
    releaseSlow: () => releaseSlow(),
    slowEntered,
    signalSlowEntered: () => signalSlowEntered(),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    appendFile: async (...args: Parameters<typeof actual.appendFile>) => {
      appendState.inFlight += 1;
      appendState.maxInFlight = Math.max(appendState.maxInFlight, appendState.inFlight);
      try {
        const data = args[1];
        const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
        const isSlow = text.includes('"type":"slow"');
        appendState.started.push(isSlow ? "slow" : "fast");
        if (isSlow) {
          appendState.signalSlowEntered();
          await appendState.slowReleased;
        }
        return await actual.appendFile(...args);
      } finally {
        appendState.inFlight -= 1;
      }
    },
  };
});

const { appendEvent, getSidecarPath, readSession } = await import(
  "../../../../../src/platform/adapters/pi/session/sidecar-persister.ts"
);

let workspace: string;
let originalCwd: string;

beforeEach(() => {
  appendState.inFlight = 0;
  appendState.maxInFlight = 0;
  appendState.started.length = 0;
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-sidecar-order-")));
  originalCwd = process.cwd();
  process.chdir(workspace);
  mkdirSync(join(workspace, ".rolebox", "pi-sessions"), { recursive: true });
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(workspace, { recursive: true, force: true });
});

describe("sidecar append ordering (PI-P2-5)", () => {
  it("serializes concurrent appendEvent calls and preserves call order", async () => {
    const events = [
      { type: "slow", seq: 1 },
      { type: "fast", seq: 2 },
      { type: "fast", seq: 3 },
      { type: "fast", seq: 4 },
    ];
    // Fire-and-forget in the same pattern the process runner uses.
    const slowWrite = appendEvent("ordered", events[0]);
    const followUpWrites = events.slice(1).map((event) => appendEvent("ordered", event));
    await appendState.slowEntered;
    // Serialization holds the second appendFile call until the slow first one resolves.
    expect(appendState.started).toEqual(["slow"]);
    expect(appendState.inFlight).toBe(1);
    appendState.releaseSlow();
    const results = await Promise.all([slowWrite, ...followUpWrites]);

    expect(results).toEqual([true, true, true, true]);
    expect(appendState.maxInFlight).toBe(1);
    expect(appendState.started).toEqual(["slow", "fast", "fast", "fast"]);
    const persisted = await readSession("ordered");
    expect(persisted).toEqual(events);
    expect(await readSession("ordered")).toHaveLength(4);
  });

  it("drops an incomplete trailing line without losing earlier events", async () => {
    const path = getSidecarPath("partial-tail");
    writeFileSync(
      path,
      JSON.stringify({ type: "message_start", id: "m1" }) + "\n" + '{"type":"message_end"',
      "utf8",
    );
    expect(await readSession("partial-tail")).toEqual([
      { type: "message_start", id: "m1" },
    ]);
  });
});
