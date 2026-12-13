import { describe, expect, it } from "vitest";
import {
  modelStateOf,
  persistedBaseModelOf,
} from "../../../../../src/platform/adapters/pi/roles/role-model-state.ts";

describe("Pi role switcher model-state helpers", () => {
  it("parses live model strings and host model objects into provider/id pairs", () => {
    expect(modelStateOf("provider/model")).toEqual({ provider: "provider", id: "model" });
    expect(modelStateOf("not-a-qualified-model")).toBeUndefined();
    const live = { provider: "p", id: "m" };
    expect(modelStateOf(live)).toEqual({ provider: "p", id: "m", model: live });
    expect(modelStateOf({ provider: "p", modelID: "m2" })).toEqual({
      provider: "p",
      id: "m2",
      model: { provider: "p", modelID: "m2" },
    });
    expect(modelStateOf({ provider: "p", id: "" })).toBeUndefined();
    expect(modelStateOf(["p", "m"])).toBeUndefined();
    expect(modelStateOf(null)).toBeUndefined();
  });

  it("reads persisted base model references alongside the active role id", () => {
    expect(persistedBaseModelOf({ baseModel: { provider: "p", id: "m" } })).toEqual({
      provider: "p",
      id: "m",
    });
    expect(persistedBaseModelOf({ baseModel: { provider: "p" } })).toBeUndefined();
    expect(persistedBaseModelOf({ baseModel: "p/m" })).toBeUndefined();
    expect(persistedBaseModelOf({ id: "role" })).toBeUndefined();
  });
});
