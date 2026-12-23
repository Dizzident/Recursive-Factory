import { describe, expect, it } from "vitest";

import { deletionLists } from "@/components/project-delete-dialog";

const ALWAYS = [/records in Recursive Factory/, /conversation logs/, /agent home folder, with its stored Claude login/, /Linux user and group/];

describe("what the deletion dialog lists", () => {
  it("always lists the rows, logs, home with its login, user and group; the code only when the box is checked", () => {
    for (const checked of [false, true]) {
      const { removed, kept } = deletionLists(checked, false);
      for (const item of ALWAYS) expect(removed.some((line) => item.test(line))).toBe(true);
      expect(removed.some((line) => /code folder.*never pushed/.test(line))).toBe(checked);
      expect(kept.some((line) => /code folder/.test(line))).toBe(!checked);
    }
  });

  it("says an imported parent repository stays on GitHub", () => {
    expect(deletionLists(true, true).kept).toContain("The imported parent repository on GitHub");
    expect(deletionLists(true, true).removed).not.toContain("The parent and module repositories on GitHub");
  });
});
