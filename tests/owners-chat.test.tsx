// The owners' chat: storage, redaction, paging, the page, project deletion and the schema step.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as unknown[][]);
const cookieStore = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
// The waiting label only shows while a form is being sent: render it beside the button's own text.
vi.mock("@/components/pending-submit-button", () => ({
  PendingSubmitButton: ({ children, pendingLabel }: { children: React.ReactNode; pendingLabel?: string }) => (
    <button data-pending={pendingLabel}>{children}</button>
  )
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return {
    ...actual,
    getLogger: (scope: string) => Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void logged.push([scope, level, ...args])]))
  };
});

import { postOwnersChatAction } from "@/app/(workspace)/projects/[projectId]/actions";
import ProjectPage from "@/app/(workspace)/projects/[projectId]/page";
import { OwnersChatPanel } from "@/components/owners-chat";
import { loginWithInternalOAuth } from "@/lib/auth";
import { getDb } from "@/lib/db/connection";
import { memberScope } from "@/lib/list-scope";
import {
  CURRENT_DATA_SCHEMA_VERSION,
  createProject,
  deleteProjectWithOptions,
  getDataSchemaVersionForTests,
  listOwnersChatMessages,
  pageOwnersChat,
  runDataUpgrades
} from "@/lib/mock-db";
import { ownersChatContext, postOwnersChat } from "@/lib/owners-chat";
import type { UserRole } from "@/lib/types";
import { MAX_SUMMARY_CHARS } from "@/lib/workflows/thread";

const CORE = "p-recursive-core";
const DEV = { id: "u-standard", role: "standard" as UserRole };
const post = (text: string, extra: Partial<Parameters<typeof postOwnersChat>[0]> = {}) =>
  postOwnersChat({ projectId: CORE, authorType: "owner", authorName: "Architect", text, ...extra })!;

describe("messages", () => {
  it("are redacted and capped, and logged without their text", () => {
    const message = post(`purple-elephant password=hunter2hunter2 ${"long sentence. ".repeat(500)}`);
    expect(message.text).not.toContain("hunter2hunter2");
    // Cut with a short visible marker, as the workflow thread does.
    expect(message.text.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS + 100);
    expect(JSON.stringify(logged)).not.toContain("purple-elephant");
    expect(postOwnersChat({ projectId: CORE, authorType: "person", authorName: "dev", text: "   " })).toBeUndefined();
  });

  it("are written once per run key, and a person's are always marked", () => {
    const first = post("one", { key: "F1", runId: "wr-1" });
    expect(post("two", { key: "F1", runId: "wr-1" }).id).toBe(first.id);
    expect(post("hello", { authorType: "person", personInfluenced: false }).personInfluenced).toBe(true);
    expect(listOwnersChatMessages(CORE).map((message) => [message.seq, message.text])).toEqual([[1, "one"], [2, "hello"]]);
  });

  it("are paged newest first and only within the scope", () => {
    for (let index = 1; index <= 120; index += 1) post(`message ${index}`);
    const first = pageOwnersChat(memberScope(DEV), CORE, {});
    expect(first.items).toHaveLength(50);
    expect(first.items[0]!.text).toBe("message 120");
    expect(pageOwnersChat(memberScope(DEV), CORE, { cursor: first.nextCursor }).items[0]!.text).toBe("message 70");
    expect(pageOwnersChat(memberScope({ id: "u-outsider", role: "admin" as UserRole }), CORE, {}).items).toEqual([]);
  });

  it("keep people's messages in the context when space runs out, and leave out influenced ones", () => {
    post("from a person", { authorType: "person" });
    post("influenced words", { personInfluenced: true });
    for (let index = 0; index < 20; index += 1) post(`filler ${index} ${"x".repeat(100)}`);
    const context = ownersChatContext(CORE, undefined, 600);
    expect(context.text).toContain("from a person");
    expect(context.text).not.toContain("influenced words");
    expect(context.includesPersonMessage).toBe(true);
    expect(ownersChatContext(CORE, "2999-01-01").includesPersonMessage).toBe(false);
  });

  it("go when the project is deleted", async () => {
    const project = createProject({ name: "Short lived", description: "d", githubOrg: "acme", createdByUserId: "u-admin" });
    post("bye", { projectId: project.id });
    const result = await deleteProjectWithOptions({ projectId: project.id, actorUserId: "u-admin", projectNameConfirmation: "Short lived", deleteRepositories: false });
    expect(result.ok).toBe(true);
    expect(listOwnersChatMessages(project.id)).toEqual([]);
  });
});

describe("v19: the owners' chat index", () => {
  const INDEX = "idx_list_owners_chat_project";
  const hasIndex = () => Boolean(getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX));

  it.each(["with records", "with no records"])("is added to a database %s, and the step can run twice", (state) => {
    getDb().exec(`DROP INDEX IF EXISTS ${INDEX}`);
    if (state === "with no records") getDb().prepare("DELETE FROM records").run();
    for (let round = 0; round < 2; round += 1) {
      getDb().prepare("UPDATE metadata SET value = '18' WHERE key = 'data_schema_version'").run();
      runDataUpgrades();
      expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
      expect(hasIndex()).toBe(true);
    }
  });
});

describe("the panel and the post", () => {
  it("shows who, when, the run and the tasks, with a person marked", () => {
    post("ranked", { runId: "wr-9", runKind: "workflow", taskIds: ["it-501"] });
    post("a person here", { authorType: "person", authorName: "dev" });
    const markup = renderToStaticMarkup(<OwnersChatPanel projectId={CORE} page={pageOwnersChat(memberScope(DEV), CORE, {})} params={{}} />);
    expect(markup).toContain(`/projects/${CORE}/workflows/wr-9`);
    expect(markup).toContain("Tasks: it-501");
    expect(markup).toContain("(person)");
    expect(markup).toContain("Message to the owners");
    expect(markup).toContain('data-pending="Posting…"');
  });

  it("stores a member's message as a person's, without logging its text", async () => {
    cookieStore.clear();
    await loginWithInternalOAuth("dev", "dev");
    const data = new FormData();
    data.set("projectId", CORE);
    data.set("message", "purple-elephant first please");
    logged.length = 0;
    await expect(postOwnersChatAction(data)).rejects.toThrow();
    expect(listOwnersChatMessages(CORE)).toEqual([expect.objectContaining({ authorType: "person", authorName: "dev", userId: "u-standard", personInfluenced: true })]);
    expect(JSON.stringify(logged)).not.toContain("purple-elephant");
  });

  it.each([
    [{ saved: "chat" }, "status", "Message posted."],
    [{ error: "chat_empty" }, "alert", "Write a message first."]
  ])("announces the result of a post: %o", async (query, role, text) => {
    cookieStore.clear();
    await loginWithInternalOAuth("dev", "dev");
    const markup = renderToStaticMarkup(await ProjectPage({ params: Promise.resolve({ projectId: CORE }), searchParams: Promise.resolve(query) }));
    expect(markup).toMatch(new RegExp(`<p role="${role}"[^>]*>${text}`));
  });
});
