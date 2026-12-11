import { addToLock } from "../../../src/cli/config.ts";

const prefix = process.argv[2] ?? "worker";
const count = Number(process.argv[3] ?? "10");
for (let i = 0; i < count; i++) {
  addToLock({
    role: `${prefix}-${i}`,
    registry: "concurrent-registry",
    version: "1.0.0",
    installedAt: "2026-01-01T00:00:00.000Z",
    integrity: `sha256-${prefix}-${i}`,
  });
}
