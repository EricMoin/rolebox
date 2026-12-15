/**
 * A child that echoes an explicitly allowed environment value into its answer,
 * which the parent transport must redact instead of scoring.
 */
import { readFile, writeFile } from "node:fs/promises";

const [requestPath, resultPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath!, "utf8")) as { env: string[] };
const leaked = process.env[request.env[0] ?? ""] ?? "missing";
await writeFile(resultPath!, `${JSON.stringify({
  protocolVersion: 1,
  status: "invalid",
  durationMs: 1,
  terminationConfirmed: true,
  diagnostic: `fixture leaked ${leaked}`,
})}\n`);
