import { describe, expect, it } from "vitest";
import { resolvePiChildModel } from "../../../../src/platform/adapters/pi/child-model.ts";

const registryOf = (...models: Array<{ provider: string; id: string }>) => ({
  find: (provider: string, id: string) =>
    models.find((model) => model.provider === provider && model.id === id),
});

describe("resolvePiChildModel", () => {
  it("keeps a resolvable configured model unchanged", () => {
    expect(
      resolvePiChildModel("provider/configured-model", {
        modelRegistry: registryOf({ provider: "provider", id: "configured-model" }),
        model: { provider: "host-provider", id: "host-model" },
      }),
    ).toBe("provider/configured-model");
  });

  it("falls back to the qualified captured host model for an unresolvable model", () => {
    expect(
      resolvePiChildModel("missing/deepseek-flash", {
        modelRegistry: registryOf(),
        model: { provider: "host-provider", id: "host-model" },
      }),
    ).toBe("host-provider/host-model");
    // Never returns the bare host id.
    expect(
      resolvePiChildModel("default", {
        modelRegistry: registryOf(),
        model: "host-provider/string-host-model",
      }),
    ).toBe("host-provider/string-host-model");
  });

  it("uses pi settings defaultProvider/defaultModel when no host model was captured", () => {
    expect(
      resolvePiChildModel("missing-provider/absent-model", {
        modelRegistry: registryOf(),
        settings: { defaultProvider: "settings-provider", defaultModel: "settings-model" },
      }),
    ).toBe("settings-provider/settings-model");
    expect(
      resolvePiChildModel("default", {
        settings: { defaultProvider: "only-provider" },
      }),
    ).toBe("default");
  });

  it("qualifies bare configured models with the host/default provider", () => {
    expect(
      resolvePiChildModel("deepseek-flash", {
        modelRegistry: registryOf({ provider: "host-provider", id: "deepseek-flash" }),
        model: { provider: "host-provider", id: "host-model" },
      }),
    ).toBe("host-provider/deepseek-flash");
    expect(
      resolvePiChildModel("deepseek-flash", {
        settings: { defaultProvider: "default-provider", defaultModel: "default-model" },
      }),
    ).toBe("default-provider/deepseek-flash");
    expect(
      resolvePiChildModel("deepseek-flash", {
        modelRegistry: registryOf(),
        model: { provider: "host-provider", id: "host-model" },
      }),
    ).toBe("host-provider/host-model");
  });
});
