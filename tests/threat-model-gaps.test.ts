import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { GATE_CODE_FILES } from "@/lib/autonomy/policy";
import { GAP_NAME, renderGapsIndex } from "@/lib/records/indexes";

const FOLDER = join(process.cwd(), "docs/security/known-gaps");
const gapFiles = () => readdirSync(FOLDER).filter((name) => GAP_NAME.test(name));

/** Gaps are cited by number, so the numbered files are 1, 2, 3 ... with none skipped; a new gap is named by its session. */
function numberedInOrder(names: string[]): boolean {
  const numbers = names.flatMap((name) => GAP_NAME.exec(name)?.[1] ?? []).map(Number).sort((a, b) => a - b);
  return numbers.length > 0 && numbers.every((number, index) => number === index + 1);
}

describe("threat model known gaps", () => {
  it("keeps the gaps numbered before 2026-12-26 as files 001 to 100, none skipped", () => {
    const names = gapFiles();
    expect(numberedInOrder(names)).toBe(true);
    expect(names.filter((name) => /^\d{3}\.md$/.test(name)).length).toBeGreaterThanOrEqual(100);
  });

  it("keeps each numbered gap's own number as the start of its text", () => {
    for (const name of gapFiles().filter((file) => /^\d{3}\.md$/.test(file) && Number(file.slice(0, 3)) <= 100)) {
      expect(readFileSync(join(FOLDER, name), "utf8")).toMatch(new RegExp(`^${Number(name.slice(0, 3))}\\. \\*\\*`));
    }
  });

  it("names no protected file among those gap 98 says are not protected, and no other file as protected since", () => {
    const text = readFileSync(join(FOLDER, "098.md"), "utf8").split("\n").find((line) => line.startsWith("98. "))!;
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

  it("no longer holds the list in the threat model", () => {
    const model = readFileSync(join(process.cwd(), "docs/security/threat-model.md"), "utf8");
    const section = model.split("\n## Known gaps\n")[1]?.split("\n## ")[0] ?? "";
    expect(section).toContain("known-gaps/");
    expect(section.match(/^\d+\.\s/gm)).toBeNull();
  });

  it("lists every gap file in the index, old ones by number and new ones by name", () => {
    const index = renderGapsIndex([
      { name: "002.md", content: "2. **Second.** Text." },
      { name: "s-1610-1.md", content: "**A new one.** Text." },
      { name: "001.md", content: "1. **First.** Text." },
      { name: "notes.txt", content: "not a gap" }
    ]);
    expect(index.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- [1](001.md): First.", "- [2](002.md): Second.", "- [s-1610-1](s-1610-1.md): A new one."]);
  });

  it.each([
    ["a skipped number", ["001.md", "002.md", "004.md"]],
    ["no gaps at all", []]
  ])("fails for %s", (_name, names) => {
    expect(numberedInOrder(names)).toBe(false);
  });
});
