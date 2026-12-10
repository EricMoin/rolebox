import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CAPTURE_ATTACHMENT_LIMIT_BYTES,
  CAPTURE_DIRECTORY_MODE,
  CAPTURE_FILE_MODE,
  InsecureCaptureFileError,
  buildFileAttachment,
  captureTimestamp,
  createCaptureSequence,
  ensurePrivateDirectory,
  writePrivateFile,
} from "../../src/utils/capture-artifacts.ts";

const POSIX = process.platform !== "win32";

describe("shared capture artifacts", () => {
  it("formats UTC stamps, sequences and attachments", () => {
    expect(captureTimestamp(new Date("2026-10-25T01:28:05.123Z"))).toBe("20261025T012805123Z");
    const next = createCaptureSequence();
    expect([next(), next(), next()]).toEqual([1, 2, 3]);
    expect(CAPTURE_ATTACHMENT_LIMIT_BYTES).toBe(32 * 1024 * 1024);
    expect(buildFileAttachment(new Uint8Array([1, 2]), "image/png", "shot.png")).toEqual({
      type: "file",
      mime: "image/png",
      url: "data:image/png;base64,AQI=",
      filename: "shot.png",
    });
  });

  it.skipIf(!POSIX)("creates owner-only directories and can preserve an existing mode", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-artifact-dir-"));
    try {
      const directory = join(root, "capture");
      ensurePrivateDirectory(directory);
      expect(statSync(directory).mode & 0o777).toBe(CAPTURE_DIRECTORY_MODE);

      const custom = join(root, "custom");
      mkdirSync(custom, { mode: 0o755 });
      writeFileSync(join(custom, "file.txt"), "x");
      const before = statSync(custom).mode;
      ensurePrivateDirectory(custom, { tightenExisting: false });
      expect(statSync(custom).mode).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!POSIX)("writes owner-only regular files and truncates previous bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-artifact-file-"));
    try {
      const path = join(root, "nested", "capture.png");
      writePrivateFile(path, Buffer.from("longer payload"), { createParent: true });
      writePrivateFile(path, Buffer.from("new"));
      expect(readFileSync(path, "utf-8")).toBe("new");
      expect(statSync(path).mode & 0o777).toBe(CAPTURE_FILE_MODE);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!POSIX)("refuses symlink and hard-linked destinations without writing", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-artifact-links-"));
    try {
      const target = join(root, "target.txt");
      writeFileSync(target, "unchanged");
      const symlink = join(root, "symlink.txt");
      symlinkSync(target, symlink);
      expect(() => writePrivateFile(symlink, Buffer.from("bad"))).toThrow();
      expect(readFileSync(target, "utf-8")).toBe("unchanged");

      const hardlink = join(root, "hardlink.txt");
      linkSync(target, hardlink);
      expect(() => writePrivateFile(hardlink, Buffer.from("bad"))).toThrow(InsecureCaptureFileError);
      expect(readFileSync(target, "utf-8")).toBe("unchanged");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates paths at every file-write boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-artifact-validate-"));
    try {
      const validations: string[] = [];
      const path = join(root, "capture.png");
      writePrivateFile(path, new Uint8Array([1]), {
        createParent: true,
        validate: () => { validations.push("validate"); },
      });
      expect(validations.length).toBeGreaterThanOrEqual(3);
      expect(readFileSync(path)[0]).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
