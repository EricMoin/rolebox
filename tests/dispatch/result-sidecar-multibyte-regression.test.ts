import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  spillToFile,
  applySidecarWindow,
  readSidecarTail,
} from "../../src/dispatch/completion/result-extractor.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ── Regression: multibyte (CJK) sidecar windowing ────────────────────
//
// Guards the character-offset contract for sidecar windows: `offset`/`limit`
// are CHARACTER offsets (matching `applyWindow`), so `nextOffset` from one
// window is a valid input for the next, and `readSidecarTail` returns exactly
// N characters. Earlier implementations byte-sliced the sidecar and drifted on
// multi-byte (CJK) content; these assertions fail if that regression returns.

// CJK payload: 200 lines, each containing multi-byte characters.
const fullText = Array.from({ length: 200 }, (_, i) => "这是中文内容行，包含多字节字符。line " + i).join("\n");

describe("result sidecar multibyte regression", () => {
  let tmpDir: string;
  let sidecar: string;

  beforeEach(() => {
    // Create the throwaway sidecar inside the test lifecycle so module
    // collection never touches the filesystem.
    tmpDir = mkdtempSync(join(tmpdir(), "result-sidecar-mb-regression-"));
    sidecar = spillToFile("task-mb-1", fullText, tmpDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("window reads return precise contiguous character slices (no multibyte drift)", () => {
    const w1 = applySidecarWindow(sidecar, { maxChars: 120, offset: 0, limit: 120 }, fullText.length);
    expect(w1).not.toBeNull();
    const off2 = w1!.nextOffset;
    expect(off2).toBeDefined();

    // Character-offset contract: window 2 must be the exact slice following window 1.
    const w2 = applySidecarWindow(sidecar, { maxChars: 120, offset: off2!, limit: 120 }, fullText.length);
    expect(w2).not.toBeNull();
    expect(w2!.text).toBe(fullText.slice(off2!, off2! + w2!.text.length));
  });

  it("tail returns exactly the requested number of characters", () => {
    const tail = readSidecarTail(sidecar, 100);
    expect(tail).not.toBeNull();
    expect(tail).toBe(fullText.slice(-100));
    expect(tail!.length).toBe(100);
  });
});
