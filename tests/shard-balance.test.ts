// The split of the test files into GitHub CI's parts (`vitest run --shard=i/n`, tests/shard-balance.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain JavaScript on purpose: it runs in the test image as a step of its own.
import { partsProblems as untypedPartsProblems } from "../scripts/check-test-parts.mjs";
import { balancedShard, SECONDS_PER_BYTE, testFileWeights } from "./shard-balance";
import { makeTempDir } from "./temp";

const partsProblems = untypedPartsProblems as (whole: readonly string[], parts: readonly (readonly string[])[]) => string[];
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

describe("a missing, broken or odd weight", () => {
  it.each([
    ["no file of measured times", undefined],
    ["a file that is no JSON", "{ not json"],
    ["a list of the wrong kind", JSON.stringify({ seconds: ["tests/f01.test.ts"] })],
    ["times that are no numbers", JSON.stringify({ seconds: { "tests/f01.test.ts": "many", "tests/f02.test.ts": null } })]
  ])("never drops or repeats a file, only makes the parts uneven: %s", (_name, contents) => {
    const root = makeTempDir("rf-shard-");
    mkdirSync(join(root, "tests"));
    if (contents !== undefined) writeFileSync(join(root, "tests", "ci-test-seconds.json"), contents);
    const of = testFileWeights(root);
    for (const count of [1, 3, 8]) expect(partsProblems(files, parts(files, count, of))).toEqual([]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -5, 0])("counts a weight of %s as one second and keeps every file once", (odd) => {
    const of = (path: string) => (path === "tests/f03.test.ts" || path === "tests/f40.test.ts" ? odd : weight(path));
    const split = parts(files, 8, of);
    expect(partsProblems(files, split)).toEqual([]);
    expect(split.map((part) => [...part].sort())).toEqual(parts([...files].reverse(), 8, of).map((part) => [...part].sort()));
  });
});

describe("the check that the parts run every file once (scripts/check-test-parts.mjs)", () => {
  it("finds nothing wrong with a split that runs each file once", () => {
    expect(partsProblems(["a.test.ts", "b.test.ts", "c.test.ts"], [["b.test.ts"], ["c.test.ts", "a.test.ts"]])).toEqual([]);
  });

  it.each([
    ["a file left out", [["a.test.ts"], ["c.test.ts"]], ["b.test.ts is in no part"]],
    ["a file twice", [["a.test.ts", "b.test.ts"], ["b.test.ts", "c.test.ts"]], ["b.test.ts is in parts 1, 2"]],
    ["a file not in the whole list", [["a.test.ts", "b.test.ts"], ["c.test.ts", "d.test.ts"]], ["d.test.ts is in a part but not in the whole list"]],
    ["no part at all", [], ["a.test.ts is in no part", "b.test.ts is in no part", "c.test.ts is in no part"]]
  ])("names %s", (_name, split, problems) => {
    expect(partsProblems(["a.test.ts", "b.test.ts", "c.test.ts"], split as string[][])).toEqual(problems);
  });

  it("refuses an empty whole list, so that a run that found no files never passes", () => {
    expect(partsProblems([], [[], []])).toEqual(["the whole list is empty"]);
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
