import { describe, it, expect } from "vitest";
import {
  createActiveAgentRef,
  type ActiveAgentRef,
} from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";

describe("createActiveAgentRef", () => {
  it("defaults to null (base agent)", () => {
    const ref = createActiveAgentRef();
    expect(ref.get()).toBeNull();
  });

  it("accepts an initial seed value", () => {
    const ref = createActiveAgentRef("emperor--jinyiwei");
    expect(ref.get()).toBe("emperor--jinyiwei");
  });

  it("set() updates the current value", () => {
    const ref = createActiveAgentRef();
    ref.set("emperor");
    expect(ref.get()).toBe("emperor");
  });

  it("set(null) clears back to the base agent", () => {
    const ref = createActiveAgentRef("emperor");
    ref.set(null);
    expect(ref.get()).toBeNull();
  });

  it("produces independent refs", () => {
    const a: ActiveAgentRef = createActiveAgentRef("a");
    const b: ActiveAgentRef = createActiveAgentRef("b");
    a.set("changed");
    expect(a.get()).toBe("changed");
    expect(b.get()).toBe("b");
  });
});

describe("createActiveAgentRef — session-scoped selections", () => {
  it("distinguishes not recorded, explicit null clear and a role id per session", () => {
    const ref = createActiveAgentRef();
    expect(ref.getRecorded("sess-a")).toBeUndefined();
    expect(ref.has("sess-a")).toBe(false);
    expect(ref.get("sess-a")).toBeNull();

    ref.setForSession("sess-a", null);
    expect(ref.has("sess-a")).toBe(true);
    expect(ref.getRecorded("sess-a")).toBeNull();
    expect(ref.get("sess-a")).toBeNull();

    ref.setForSession("sess-a", "role-a");
    expect(ref.getRecorded("sess-a")).toBe("role-a");
    expect(ref.get("sess-a")).toBe("role-a");

    // Another session has no record and keeps the process default.
    expect(ref.has("sess-b")).toBe(false);
    expect(ref.getRecorded("sess-b")).toBeUndefined();
    expect(ref.get("sess-b")).toBeNull();
  });

  it("isolates sessions sharing one ref and supports session-keyed get/set", () => {
    const ref = createActiveAgentRef();
    ref.set("role-a", "sess-a");
    ref.set("role-b", "sess-b");
    expect(ref.get("sess-a")).toBe("role-a");
    expect(ref.get("sess-b")).toBe("role-b");
    // Legacy no-session access does not observe another session's selection.
    expect(ref.get()).toBeNull();
    ref.set("role-legacy");
    expect(ref.get()).toBe("role-legacy");
    expect(ref.get("sess-a")).toBe("role-a");
  });

  it("uses the seeded process default for unrecorded sessions and explicit clears override it", () => {
    const ref = createActiveAgentRef("seeded-role");
    expect(ref.getDefault()).toBe("seeded-role");
    expect(ref.get("sess-a")).toBe("seeded-role");
    ref.setForSession("sess-a", null);
    expect(ref.get("sess-a")).toBeNull();
    expect(ref.get("sess-b")).toBe("seeded-role");
    ref.setDefault("other-seed");
    expect(ref.get("sess-b")).toBe("other-seed");
  });
});
