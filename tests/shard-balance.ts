import { readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Which test files run in part `index` of `count` (`vitest run --shard=index/count`, GitHub CI's parts). Vitest's own
 * split gives every part the same number of files by a hash of their paths, so the part that drew the longest files
 * took far longer than the rest. Here the longest file goes first, each to the part with the least time so far, ties to
 * the lower path and the lower part: every part computes the same split from the same files and weights, so each file
 * runs in exactly one part. A weight only makes the parts even or uneven; it never adds or drops a file.
 */
export function balancedShard<T>(files: readonly T[], pathOf: (file: T) => string, weightOf: (path: string) => number, index: number, count: number): T[] {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 1 || index > count) throw new Error(`Not a part: ${index}/${count}`);
  // A weight that is no positive number counts one second: it never drops a file or fails the split.
  const sure = (weight: number) => (Number.isFinite(weight) && weight > 0 ? weight : 1);
  const order = files.map((file) => ({ file, path: pathOf(file), weight: sure(weightOf(pathOf(file))) })).sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const totals = new Array<number>(count).fill(0);
  const mine: T[] = [];
  for (const entry of order) {
    let part = 0;
    for (let other = 1; other < count; other += 1) if (totals[other] < totals[part]) part = other;
    totals[part] += entry.weight;
    if (part === index - 1) mine.push(entry.file);
  }
  return mine;
}

/** Seconds a file without a measured time is taken to need per byte: the median of the measured files (`ci-test-seconds.json`). */
export const SECONDS_PER_BYTE = 0.0003;

/**
 * The weight of each test file, by its path from `root`: the seconds measured in a GitHub CI run (`ci-test-seconds.json`),
 * else an estimate from its size, at least one second. A file that cannot be read weighs one second.
 */
export function testFileWeights(root: string): (path: string) => number {
  let seconds: Record<string, number> = {};
  try {
    const parsed = JSON.parse(readFileSync(join(root, "tests", "ci-test-seconds.json"), "utf8")) as { seconds?: Record<string, number> };
    seconds = parsed.seconds ?? {};
  } catch {
    seconds = {};
  }
  return (path) => {
    const name = relative(root, join(root, path)).split("\\").join("/");
    const measured = seconds[name];
    if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) return measured;
    try {
      return Math.max(1, statSync(join(root, name)).size * SECONDS_PER_BYTE);
    } catch {
      return 1;
    }
  };
}
