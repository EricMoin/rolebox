import { describe, expect, it } from "vitest";

import * as realPaths from "../../src/cli/paths.ts";
import { createPathsMockPayload } from "./paths-mock.ts";

describe("paths-mock payload helper", () => {
  it("spreads every real export and only overrides the requested entries", () => {
    const payload = createPathsMockPayload();
    for (const [key, value] of Object.entries(realPaths)) {
      expect(key in payload).toBe(true);
      expect(payload[key]).not.toBeUndefined();
      if (typeof value === "function") expect(typeof payload[key]).toBe("function");
      else expect(payload[key]).toBe(value);
    }
    // The `?real` query is a separate module instance, so compare behavior
    // rather than function identity.
    expect((payload.getPlatform as () => string)()).toBe(realPaths.getPlatform());

    const dataDir = () => "/mock/data";
    const configDir = () => "/mock/config";
    const syncTarget = () => "/mock/sync";
    const overridden = createPathsMockPayload({
      getDataDir: dataDir,
      getConfigDir: configDir,
      extra: { getSyncTarget: syncTarget },
    });
    expect(overridden.getDataDir).toBe(dataDir);
    expect(overridden.getConfigDir).toBe(configDir);
    expect(overridden.getSyncTarget).toBe(syncTarget);
    expect(overridden.getRolesDir).toBe(payload.getRolesDir);
    expect(typeof payload.getDataDir).toBe("function");
  });
});
