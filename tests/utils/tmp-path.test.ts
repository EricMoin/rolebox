import { describe, expect, it } from "vitest";
import { uniqueTmpPath } from "../../src/utils/tmp-path.ts";
import * as functionFsUtil from "../../src/function/fs-util.ts";

describe("uniqueTmpPath", () => {
  it("builds unique sibling .tmp paths with the process id", () => {
    const first = uniqueTmpPath("/workspace/state.json");
    const second = uniqueTmpPath("/workspace/state.json");
    expect(first).not.toBe(second);
    expect(first.startsWith("/workspace/state.json.")).toBe(true);
    expect(first).toContain(`.${process.pid}.`);
    expect(first.endsWith(".tmp")).toBe(true);
    expect(second.endsWith(".tmp")).toBe(true);
  });

  it("remains re-exported by function/fs-util for existing consumers", () => {
    expect(functionFsUtil.uniqueTmpPath).toBe(uniqueTmpPath);
  });
});
