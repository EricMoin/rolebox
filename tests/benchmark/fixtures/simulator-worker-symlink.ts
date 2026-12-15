/** A child that points its result path at a symlink; O_NOFOLLOW must refuse it. */
import { symlink, writeFile } from "node:fs/promises";

const [, resultPath] = process.argv.slice(2);
const target = `${resultPath!}.target`;
await writeFile(target, `${JSON.stringify({
  protocolVersion: 1, status: "invalid", durationMs: 1, terminationConfirmed: true, diagnostic: "symlink",
})}\n`);
await symlink(target, resultPath!);
