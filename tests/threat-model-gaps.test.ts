import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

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
