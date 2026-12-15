/** Simulator child that leaves read-only directories/files inside its private root. */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [requestPath, resultPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath!, "utf8")) as {
  questions: Array<{ id: string; options?: Array<{ label: string }> }>;
  context: { caseId: string };
};
await mkdir(join(process.cwd(), "locked", "deep"), { recursive: true });
await writeFile(join(process.cwd(), "locked", "deep", "note.txt"), "locked");
await chmod(join(process.cwd(), "locked", "deep", "note.txt"), 0o400);
await chmod(join(process.cwd(), "locked", "deep"), 0o500);
await chmod(join(process.cwd(), "locked"), 0o500);
const answers = request.questions.map((question) => ({
  id: question.id,
  selected: [] as string[],
  custom: `${request.context.caseId}:${question.options?.[0]?.label ?? "ok"}`,
}));
await writeFile(resultPath!, `${JSON.stringify({
  protocolVersion: 1,
  status: "completed",
  answers,
  usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
  durationMs: 1,
  terminationConfirmed: true,
  outputDigest: "a".repeat(64),
  inputTruncated: false,
})}\n`);
