import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { GATE_CODE_FILES } from "@/lib/autonomy/policy";

const HEADING = "## Known gaps";

/** The numbers of the top-level items of the Known gaps section, in file order. */
function gapNumbers(document: string): number[] {
  const start = document.indexOf(`\n${HEADING}\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const section = document.slice(start + HEADING.length + 2).split("\n## ")[0];
  return Array.from(section.matchAll(/^(\d+)\.\s/gm), (match) => Number(match[1]));
}

/** Gaps are cited by number, so the numbers are 1, 2, 3 ... in file order: none twice, none skipped, none moved. */
function numberedInOrder(numbers: number[]): boolean {
  return numbers.length > 0 && numbers.every((number, index) => number === index + 1);
}

const fixture = (...numbers: number[]) =>
  `# Model\n\n## Threats\n\n7. not a gap\n\n${HEADING}\n\nIntro.\n\n${numbers.map((number) => `${number}. **Gap.** Text.\n`).join("")}\n## Later\n\n9. not a gap\n`;

describe("threat model Known gaps", () => {
  it("numbers the gaps from 1 without a repeat, skip or reorder", () => {
    const numbers = gapNumbers(readFileSync(join(process.cwd(), "docs/security/threat-model.md"), "utf8"));
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    expect(numberedInOrder(numbers)).toBe(true);
  });

  it("names no protected file among those gap 98 says are not protected, and no other file as protected since", () => {
    const text = readFileSync(join(process.cwd(), "docs/security/threat-model.md"), "utf8").split("\n").find((line) => line.startsWith("98. "))!;
    const named = (part: string) => [...new Set(Array.from(part.matchAll(/`((?:lib|scripts)\/[^`:]+\.(?:ts|sh))`/g), (match) => match[1]))].filter((file) => file !== "lib/autonomy/policy.ts");
    const [open, since] = text.split("Four files that were named here are protected");
    expect(named(open).length).toBeGreaterThan(3);
    expect(named(open).filter((file) => GATE_CODE_FILES.includes(file))).toEqual([]);
    const protectedNow = named(since.split("Moving the parts named under (c)")[0]);
    expect(protectedNow.length).toBeGreaterThan(3);
    expect(protectedNow.filter((file) => !GATE_CODE_FILES.includes(file))).toEqual([]);
  });

  it("leaves the list of gate code to the constant: the policy names it and repeats no part of it", () => {
    const rule = readFileSync(join(process.cwd(), "docs/security/policy.md"), "utf8").split("\n").find((line) => line.startsWith("Detection reads words"))!;
    expect(rule).toContain("`GATE_CODE_FILES` (`lib/autonomy/policy.ts`)");
    // Those with a rule of their own in `diffHardStopPaths`, or named for what they do.
    const repeated = GATE_CODE_FILES.filter((file) => rule.includes(`\`${file}\``) || rule.includes(`\`${file.split("/").at(-1)}\``));
    expect(repeated).toEqual(["lib/autonomy/hard-stops.ts", "lib/autonomy/finished-work.ts", "lib/playbooks/owner-review.ts", "lib/autonomy/policy.ts"].sort((a, b) => GATE_CODE_FILES.indexOf(a) - GATE_CODE_FILES.indexOf(b)));
  });

  it("reads only the Known gaps section", () => {
    expect(gapNumbers(fixture(1, 2, 3))).toEqual([1, 2, 3]);
    expect(numberedInOrder(gapNumbers(fixture(1, 2, 3)))).toBe(true);
  });

  it.each([
    ["a duplicate number, as when two sessions pick the same one", [1, 2, 3, 3]],
    ["a skipped number", [1, 2, 4]],
    ["a reordered pair", [1, 3, 2]],
    ["no gaps at all", []],
  ])("fails for %s", (_name, numbers) => {
    expect(numberedInOrder(gapNumbers(fixture(...numbers)))).toBe(false);
  });
});
