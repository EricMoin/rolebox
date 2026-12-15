/**
 * A child that records that it was spawned and then hangs. Used to prove that
 * an abort arriving during the asynchronous pre-spawn setup window never
 * reaches `spawn`: the marker must stay absent and the response must be the
 * clean pre-start cancellation.
 */
import { writeFile } from "node:fs/promises";

const marker = process.env.BENCH_SIMULATOR_START_MARKER;
if (marker !== undefined && marker.length > 0) {
  await writeFile(marker, JSON.stringify({ pid: process.pid }));
}
setInterval(() => {}, 1_000);
