import { describe, expect, it } from "vitest";

import { additionsOnlyFile, isMergeableText, resolveAdditionsOnly } from "@/lib/integration-additions";

const conflict = (ours: string, base: string, theirs: string) => `<<<<<<< ours\n${ours}||||||| base\n${base}=======\n${theirs}>>>>>>> theirs\n`;

describe("additionsOnlyFile", () => {
  it("covers only the two shared logs, by their exact path", () => {
    expect(additionsOnlyFile("docs/security/change-log.md")).toBe(true);
    expect(additionsOnlyFile("IMPLEMENTATION_PLAN.md")).toBe(true);
    for (const path of ["change-log.md", "docs/IMPLEMENTATION_PLAN.md", "implementation_plan.md", "docs/security/policy.md", "constructor", "__proto__"]) {
      expect(additionsOnlyFile(path)).toBe(false);
    }
  });
});

describe("resolveAdditionsOnly", () => {
  const merged = `head\n${conflict("from integration\n", "", "from the branch\n")}tail\n`;

  it("puts the merged branch's block above in the change log and below in the plan", () => {
    expect(resolveAdditionsOnly("docs/security/change-log.md", merged)).toBe("head\nfrom the branch\nfrom integration\ntail\n");
    expect(resolveAdditionsOnly("IMPLEMENTATION_PLAN.md", merged)).toBe("head\nfrom integration\nfrom the branch\ntail\n");
  });

  it("keeps both blocks of every hunk, lines intact", () => {
    const two = `${conflict("  a1 \n\n", "", "\tb1\n")}middle\n${conflict("a2\n", "", "b2\n")}`;
    expect(resolveAdditionsOnly("IMPLEMENTATION_PLAN.md", two)).toBe("  a1 \n\n\tb1\nmiddle\na2\nb2\n");
  });

  it.each([
    ["a hunk with a base line", conflict("- [x] a\n- [ ] b\n", "- [ ] a\n- [ ] b\n", "- [ ] a\n- [x] b\n")],
    ["a blank base line", conflict("a\n", "\n", "b\n")],
    ["one good hunk and one with a base", `${conflict("a\n", "", "b\n")}x\n${conflict("c\n", "old\n", "d\n")}`],
    ["no hunk at all", "just text\n"],
    ["a hunk without a base section", "<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n"],
    ["an unclosed hunk", "<<<<<<< ours\na\n||||||| base\n=======\nb\n"],
    ["a stray separator", `=======\n${conflict("a\n", "", "b\n")}`],
    ["a marker inside a hunk", conflict("<<<<<<< again\n", "", "b\n")],
    ["a longer marker", conflict("a\n", "", "b\n").replace("<<<<<<<", "<<<<<<<<<<")],
    ["a missing final newline", conflict("a\n", "", "b\n").slice(0, -1)]
  ])("resolves nothing for %s", (_name, content) => {
    expect(resolveAdditionsOnly("IMPLEMENTATION_PLAN.md", content)).toBeUndefined();
  });

  it("resolves nothing for another file", () => {
    expect(resolveAdditionsOnly("shared.txt", merged)).toBeUndefined();
  });

  // Security's documents whose lines must be merged by the session and reviewed, never by integration itself. This test
  // fails if either file is ever added to the additions-only list in `lib/integration-additions.ts`.
  it.each(["docs/security/threat-model.md", "docs/security/host-safety-list.md"])("never resolves %s itself", (path) => {
    expect(additionsOnlyFile(path)).toBe(false);
    // The same text resolves for a listed file (above), so the path is the only reason for the refusal.
    expect(resolveAdditionsOnly(path, merged)).toBeUndefined();
  });
});

describe("isMergeableText", () => {
  it("accepts ordinary text", () => {
    expect(isMergeableText("# Title\n\n- one — two\n")).toBe(true);
  });

  it.each([
    ["no final newline", "a"],
    ["an empty file", ""],
    ["CRLF", "a\r\nb\r\n"],
    ["a NUL byte", "a\0\n"],
    ["bytes that are not UTF-8", "a\ufffd\n"],
    ["a setext underline that looks like a marker", "Title\n=======\n"],
    ["a quoted conflict marker", "<<<<<<< HEAD\n"],
    ["a base marker", "|||||||\n"],
    ["a closing marker", ">>>>>>> x\n"]
  ])("refuses %s", (_name, content) => {
    expect(isMergeableText(content)).toBe(false);
  });
});
