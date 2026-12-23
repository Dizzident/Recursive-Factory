import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { deletionLists, ProjectDeleteDialog } from "@/components/project-delete-dialog";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("next/link", () => ({ default: (props: { href: string; children?: unknown }) => createElement("a", { href: props.href }, props.children as never) }));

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

  it("fits a short screen: the window has a height limit and scrolls", () => {
    const html = renderToStaticMarkup(createElement(ProjectDeleteDialog, { projectId: "p-x", projectName: "X" }));
    expect(html).toContain("max-h-[90vh]");
    expect(html).toContain("overflow-y-auto");
  });

  it("says an imported parent repository stays on GitHub", () => {
    expect(deletionLists(true, true).kept).toContain("The imported parent repository on GitHub");
    expect(deletionLists(true, true).removed).not.toContain("The parent and module repositories on GitHub");
  });
});
