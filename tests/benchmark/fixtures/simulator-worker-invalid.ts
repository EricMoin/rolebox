/** A child that writes a structurally valid envelope with an unusable answer set. */
import { writeFile } from "node:fs/promises";

const [, resultPath] = process.argv.slice(2);
await writeFile(resultPath!, `${JSON.stringify({
  protocolVersion: 1,
  status: "completed",
  answers: [{ id: "not-a-batch-question", selected: ["yes"] }],
  durationMs: 1,
  terminationConfirmed: true,
})}\n`);
