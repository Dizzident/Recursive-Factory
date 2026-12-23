/** The inbox shows how often an item was raised, when its text changed, and its earlier wordings. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => ({ get: () => undefined, set: () => {}, delete: () => {} })) }));

import { AttentionPanel } from "@/components/attention-panel";
import type { AttentionItem } from "@/lib/types";

const item: AttentionItem = {
  id: "at-1",
  projectId: "p-1",
  severity: "warning",
  title: "Volume is filling",
  detail: "95% full",
  status: "open",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-03T10:00:00.000Z"
};
const html = (extra: Partial<AttentionItem>) => renderToStaticMarkup(<AttentionPanel items={[{ ...item, ...extra }]} projectNames={new Map()} />);

describe("repeats in the attention panel", () => {
  it("says nothing for an item raised once", () => {
    const page = html({});
    expect(page).not.toContain("Seen ");
    expect(page).not.toContain("Updated ");
    expect(page).not.toContain("<details");
  });

  it("shows the count and last time without a history", () => {
    const page = html({ seenCount: 3, lastSeenAt: "2026-12-03T10:00:00.000Z" });
    expect(page).toContain("Seen 3 times, last seen 2026-12-03 10:00");
    expect(page).not.toContain("<details");
  });

  it("shows when the text changed and the earlier versions, newest first and collapsed", () => {
    const page = html({
      textUpdatedAt: "2026-12-03T10:00:00.000Z",
      versionCount: 3,
      history: [
        { title: "Volume is filling", detail: "93% full", severity: "info", date: "2026-12-01T10:00:00.000Z" },
        { title: "Volume is filling", detail: "94% full", recommendation: "Prune", severity: "warning", date: "2026-12-02T10:00:00.000Z" }
      ]
    });
    expect(page).toContain("Updated 2026-12-03 10:00 (3 versions)");
    expect(page).toContain("<details class=\"mt-1\">");
    expect(page).toContain("Earlier versions (2)");
    expect(page).toContain("Next: Prune");
    expect(page.indexOf("94% full")).toBeLessThan(page.indexOf("93% full"));
  });

  it("says when older versions were not kept", () => {
    const page = html({ textUpdatedAt: item.updatedAt, versionCount: 13, history: [{ title: "t", detail: "d", severity: "info", date: item.createdAt }] });
    expect(page).toContain("Earlier versions (1, older ones not kept)");
  });
});
