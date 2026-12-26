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
import type { AttentionNote } from "@/components/attention-panel";
import { createAttentionItem } from "@/lib/mock-db";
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

describe("Was and Now in the attention panel", () => {
  const earlier = (over: Partial<NonNullable<AttentionItem["history"]>[number]> = {}) => ({
    title: item.title,
    detail: "93% full",
    severity: "warning" as const,
    date: item.createdAt,
    ...over
  });
  const count = (page: string, text: string) => page.split(text).length - 1;

  it("shows the earlier description and the current one once", () => {
    const page = html({ history: [earlier({ detail: "91% full" }), earlier()] });
    expect(page).toContain(">Was: 93% full\nNow: 95% full</p>");
    expect(page).toContain("whitespace-pre-line");
    expect(count(page, "95% full")).toBe(1);
  });

  it("names the earlier title when the title changed", () => {
    expect(html({ history: [earlier({ title: "Volume is filling up" })] })).toContain(">Was: Volume is filling up • 93% full\nNow: 95% full</p>");
    expect(html({ history: [earlier({ title: "Old", detail: "95% full" })] })).toContain(">Was: Old • 95% full\nNow: 95% full</p>");
  });

  it.each([
    ["the advice", { recommendation: "Prune" }],
    ["the severity", { severity: "info" as const }]
  ])("shows no pair when only %s changed", (_name, change) => {
    const page = html({ history: [earlier({ detail: "95% full", ...change })] });
    expect(page).not.toContain("Was:");
    expect(page).toContain(">95% full</p>");
  });

  it("shows no pair when the earlier description is only the current one cut at the history cap", () => {
    const detail = "d ".repeat(2000);
    const cut = `${detail.slice(0, 2000 - item.title.length - "Prune".length - 1)}…`;
    const page = html({ detail, recommendation: "Prune now", history: [earlier({ detail: cut, recommendation: "Prune" })] });
    expect(page).not.toContain("Was:");
  });

  it("shows the pair for a short description that ends with an ellipsis of its own", () => {
    expect(html({ history: [earlier({ detail: "95%…" })] })).toContain("Was: 95%…");
  });

  it("shows no planted token from a keyed alert or its earlier wording", () => {
    // Planted, not a real credential.
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const call = { projectId: "p-recursive-core", severity: "warning" as const, title: "Alert", key: "disk/data" };
    createAttentionItem({ ...call, detail: `one ${token}` });
    const { item: stored } = createAttentionItem({ ...call, detail: `two ${token}` });
    expect(stored.history).toHaveLength(1);
    const page = renderToStaticMarkup(<AttentionPanel items={[stored]} projectNames={new Map()} />);
    expect(page).toContain("Was: one ");
    expect(page).not.toContain(token);
  });

  it("shows other reports and what happened to the notice, and keeps both collapsed", () => {
    const page = html({
      history: [{ title: "Disk is short", detail: "Cannot write", severity: "warning", date: "2026-12-02T10:00:00.000Z", joined: true }],
      events: [
        { at: "2026-12-02T10:00:00.000Z", what: "closed", by: "app", note: "Below 85% again." },
        { at: "2026-12-03T10:00:00.000Z", what: "reopened", by: "app", note: "It was closed." }
      ]
    });
    expect(page).toContain("Later reports (1)");
    expect(page).toContain("Disk is short");
    // The shown text was never replaced.
    expect(page).not.toContain("Was: ");
    expect(page).not.toContain("Earlier versions");
    expect(page).toContain("Closed by the app • Below 85% again.");
    expect(page.indexOf("Opened again")).toBeLessThan(page.indexOf("Closed by the app"));
    expect(page).not.toContain("<details open");
  });

  it("marks what only the user can do, and names the playbook that reported a finding", () => {
    const notes = new Map<string, AttentionNote>([[item.id, { userAction: "Enter GITHUB_CLIENT_SECRET again." }], ["at-2", { reportedBy: "Watcher", sameAs: { id: "at-3", title: "Secret unreadable" } }]]);
    const page = renderToStaticMarkup(<AttentionPanel id="only-you" items={[item, { ...item, id: "at-2" }]} projectNames={new Map()} notes={notes} />);
    expect(page).toContain("Only you");
    expect(page).toContain("What you have to do: Enter GITHUB_CLIENT_SECRET again.");
    expect(page).toContain("same condition as &quot;Secret unreadable&quot; (at-3)");
    expect(page).toContain("Reported by the playbook Watcher.");
    expect(page).toContain('id="only-you"');
    expect(html({})).not.toContain("Only you");
  });
});
