import { describe, expect, it } from "vitest";
import { sessionWorkingDirectory } from "../../../../../src/platform/adapters/dsh/session/session-directory.ts";

describe("sessionWorkingDirectory", () => {
  it("prefers the newest working-directory/change over the header cwd", () => {
    const session = {
      header: { cwd: "/initial" },
      snapshotEvents: () => [
        { type: "working-directory/change", data: { cwd: "/first" } },
        { type: "turn/start", data: {} },
        { type: "working-directory/change", data: { cwd: "/second" } },
      ],
    };
    expect(sessionWorkingDirectory(session)).toBe("/second");
  });

  it("falls back to the header cwd when no change event exists", () => {
    const session = {
      header: { cwd: "/initial" },
      events: [{ type: "turn/start", data: {} }],
    };
    expect(sessionWorkingDirectory(session)).toBe("/initial");
  });

  it("skips malformed trailing change events and falls back to an older cwd or the header", () => {
    const session = {
      header: { cwd: "/initial" },
      snapshotEvents: () => [
        { type: "working-directory/change", data: { cwd: "/first" } },
        { type: "working-directory/change", data: {} },
      ],
    };
    expect(sessionWorkingDirectory(session)).toBe("/first");

    const headerOnly = {
      header: { cwd: "/initial" },
      snapshotEvents: () => [
        { type: "working-directory/change", data: { cwd: 42 } },
        { type: "working-directory/change", data: { cwd: "" } },
      ],
    };
    expect(sessionWorkingDirectory(headerOnly)).toBe("/initial");

    const missing = {
      header: {},
      snapshotEvents: () => [{ type: "working-directory/change", data: null }],
    };
    expect(sessionWorkingDirectory(missing)).toBeUndefined();
    expect(sessionWorkingDirectory({ header: { cwd: "" }, snapshotEvents: () => [] })).toBeUndefined();
    expect(sessionWorkingDirectory(undefined)).toBeUndefined();
  });
});
