/** Simulator child that creates a tree too deep for bounded cleanup and records its root. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const [requestPath, resultPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath!, "utf8")) as {
  questions: Array<{ id: string; options?: Array<{ label: string }> }>;
  context: { caseId: string; turns: string[] };
};
await writeFile(request.context.turns[0]!, dirname(process.cwd()));
let current = join(process.cwd(), "deep");
await mkdir(current);
for (let index = 0; index < 70; index++) {
  current = join(current, "d");
  await mkdir(current);
}
const answers = request.questions.map((question) => ({
  id: question.id,
  selected: [] as string[],
  custom: `${request.context.caseId}:deep`,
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
