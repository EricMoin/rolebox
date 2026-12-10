import { describe, expect, it } from "vitest";
import { readDialogInfo } from "../../src/browse/dialog-info.ts";

describe("readDialogInfo", () => {
  it("reads each field independently with generic fallbacks", () => {
    const info = readDialogInfo({
      type: () => "confirm",
      message: () => "delete?",
      defaultValue: () => "yes",
    });
    expect(info).toEqual({ type: "confirm", message: "delete?", defaultValue: "yes" });
  });

  it("keeps the other fields when one accessor throws", () => {
    expect(readDialogInfo({
      type: () => { throw new Error("dismissed"); },
      message: () => "still here",
      defaultValue: () => "default",
    })).toEqual({ type: "dialog", message: "still here", defaultValue: "default" });
    expect(readDialogInfo({
      type: () => "prompt",
      message: () => { throw new Error("dismissed"); },
      defaultValue: () => { throw new Error("dismissed"); },
    })).toEqual({ type: "prompt", message: "", defaultValue: "" });
  });

  it("supports a dialog without defaultValue", () => {
    expect(readDialogInfo({ type: () => "alert", message: () => "notice" })).toEqual({
      type: "alert",
      message: "notice",
      defaultValue: "",
    });
  });
});
