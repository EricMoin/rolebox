/**
 * Canned simulator child for the parent transport tests: one strict completed
 * envelope whose answers echo the case id, so concurrent asks cannot be
 * confused with each other.
 */
import { readFile, writeFile } from "node:fs/promises";

const [requestPath, resultPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath!, "utf8")) as {
  questions: Array<{ id: string; options?: Array<{ label: string }> }>;
  context: { caseId: string };
};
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
