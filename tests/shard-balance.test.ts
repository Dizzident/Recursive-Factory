// The split of the test files into GitHub CI's parts (`vitest run --shard=i/n`, tests/shard-balance.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { balancedShard, SECONDS_PER_BYTE, testFileWeights } from "./shard-balance";
import { makeTempDir } from "./temp";

const files = Array.from({ length: 53 }, (_, index) => `tests/f${String(index).padStart(2, "0")}.test.ts`);
const weight = (path: string) => (path === "tests/f07.test.ts" ? 900 : path === "tests/f31.test.ts" ? 600 : 1 + (Number(path.slice(7, 9)) % 7) * 10);
const parts = (list: readonly string[], count: number, of = weight) => Array.from({ length: count }, (_, index) => balancedShard(list, (path) => path, of, index + 1, count));

describe("the split of the test files into parts", () => {
  it.each([1, 2, 3, 10, 53, 60])("runs every file in exactly one of %i parts", (count) => {
    const all = parts(files, count).flat();
    expect([...all].sort()).toEqual(files);
  });

  it("gives every part the same split, whatever order the files were found in", () => {
    const reversed = parts([...files].reverse(), 10).map((part) => [...part].sort());
    expect(reversed).toEqual(parts(files, 10).map((part) => [...part].sort()));
  });

  it("also with equal weights, by path", () => {
    const even = () => 5;
    expect(parts([...files].reverse(), 7, even).map((part) => [...part].sort())).toEqual(parts(files, 7, even).map((part) => [...part].sort()));
  });

  it("puts the longest files in parts of their own, and the rest evenly", () => {
    const split = parts(files, 10);
    const totals = split.map((part) => part.reduce((sum, path) => sum + weight(path), 0));
    expect(split.find((part) => part.includes("tests/f07.test.ts"))).toEqual(["tests/f07.test.ts"]);
    expect(split.find((part) => part.includes("tests/f31.test.ts"))).toEqual(["tests/f31.test.ts"]);
    const rest = totals.filter((total) => total < 600);
    expect(Math.max(...rest) - Math.min(...rest)).toBeLessThanOrEqual(61);
  });

  it.each([
    [0, 10],
    [11, 10],
    [1, 0],
    [1.5, 10]
  ])("refuses part %s of %s", (index, count) => {
    expect(() => balancedShard(files, (path) => path, weight, index, count)).toThrow("Not a part");
  });
});

describe("the weight of a test file", () => {
  it("is the measured seconds, else an estimate from its size of at least a second, else one second", () => {
    const root = makeTempDir("rf-shard-");
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "ci-test-seconds.json"), JSON.stringify({ seconds: { "tests/a.test.ts": 42.5, "tests/z.test.ts": -3 } }));
    writeFileSync(join(root, "tests", "b.test.ts"), "x".repeat(100_000));
    writeFileSync(join(root, "tests", "c.test.ts"), "x");
    writeFileSync(join(root, "tests", "z.test.ts"), "x".repeat(10_000));
    const of = testFileWeights(root);
    expect(of("tests/a.test.ts")).toBe(42.5);
    expect(of("tests/b.test.ts")).toBeCloseTo(100_000 * SECONDS_PER_BYTE);
    expect(of("tests/c.test.ts")).toBe(1);
    expect(of("tests/z.test.ts")).toBe(Math.max(1, 10_000 * SECONDS_PER_BYTE));
    expect(of("tests/gone.test.ts")).toBe(1);
  });

  it("is estimated from the size for every file when the measured times cannot be read", () => {
    const root = makeTempDir("rf-shard-");
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "ci-test-seconds.json"), "{ not json");
    writeFileSync(join(root, "tests", "b.test.ts"), "x".repeat(100_000));
    expect(testFileWeights(root)("tests/b.test.ts")).toBeCloseTo(100_000 * SECONDS_PER_BYTE);
  });

  it("lists only positive seconds for files that exist", () => {
    const root = resolve(__dirname, "..");
    const { seconds } = JSON.parse(readFileSync(join(root, "tests", "ci-test-seconds.json"), "utf8")) as { seconds: Record<string, number> };
    for (const [path, value] of Object.entries(seconds)) {
      expect(value, path).toBeGreaterThan(0);
      expect(() => readFileSync(join(root, path)), path).not.toThrow();
    }
  });
});
