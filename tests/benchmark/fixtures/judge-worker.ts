import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BenchmarkJudgeRequest } from "../../../src/benchmark/judge.ts";

const [requestPath, resultPath] = process.argv.slice(2) as [string, string];
const request = JSON.parse(await readFile(requestPath, "utf8")) as BenchmarkJudgeRequest;
const mode = request.rubric;
const base = {
  protocolVersion: 1,
  status: "completed",
  durationMs: 1,
  terminationConfirmed: true,
  usage: { inputTokens: 4, outputTokens: 2, costUsd: null, source: "host" },
  outputDigest: "e".repeat(64),
  verdict: { verdict: "pass", score: 0.9, reason: "Fixture verdict.", evidence: ["fixture"] },
};
const write = (value: unknown) => writeFile(resultPath, JSON.stringify(value));

switch (mode) {
  case "invalid": await writeFile(resultPath, "{"); break;
  case "unconfirmed": await write({ ...base, terminationConfirmed: false }); break;
  case "missing": break;
  case "exit": process.exit(3); break;
  case "no-verdict": await write({ ...base, verdict: undefined }); break;
  case "leak": await write({ ...base, verdict: { ...base.verdict, reason: `value=${process.env.JUDGE_TEST_SECRET}` } }); break;
  case "activation": await write({
    ...base,
    activation: {
      roleId: request.roleId ?? "judge",
      provider: request.provider,
      model: request.model,
      promptDigest: "a".repeat(64),
    },
  }); break;
  case "preset-activation": {
    // Echo the requested preset revision so the parent can verify a real child
    // transport keeps the composition evidence end to end.
    const preset = request.preset!;
    await write({
      ...base,
      presetActivation: {
        id: preset.id,
        source: preset.source,
        digest: preset.digest,
        modulesDigest: "b".repeat(64),
        moduleCount: 2,
        promptVerified: preset.promptContains !== undefined,
      },
    });
    break;
  }
  case "hang":
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1_000);
    break;
  case "readonly-cleanup": {
    await mkdir(join(process.cwd(), "locked", "deep"), { recursive: true });
    await writeFile(join(process.cwd(), "locked", "deep", "note.txt"), "locked");
    await chmod(join(process.cwd(), "locked", "deep", "note.txt"), 0o400);
    await chmod(join(process.cwd(), "locked", "deep"), 0o500);
    await chmod(join(process.cwd(), "locked"), 0o500);
    await write(base);
    break;
  }
  default:
    if (typeof mode === "string" && mode.startsWith("deep-cleanup:")) {
      await writeFile(mode.slice("deep-cleanup:".length), dirname(process.cwd()));
      let current = join(process.cwd(), "deep");
      await mkdir(current);
      for (let index = 0; index < 70; index++) {
        current = join(current, "d");
        await mkdir(current);
      }
      await write(base);
      break;
    }
    await write(base);
}
