/** Filters, search and cursors of the paged lists: pages in both directions, ties, forged input and links. */
import { beforeEach, describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, encodeCursor, filterNames, listHref, pageSize, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import {
  appendAutopilotAudit,
  createSession,
  listUsers,
  pageAuditEntries,
  pageProjects,
  pageSessions,
  type SessionListFilters
} from "@/lib/mock-db";

const CORE = "p-recursive-core";
const admin = () => memberScope(listUsers().find((user) => user.username === "admin")!);

function newSession(initialPrompt: string, createdAt?: string) {
  const session = createSession({ projectId: CORE, userId: "u-admin", agentId: "a-fullstack", initialPrompt });
  if (createdAt) {
    getDb().prepare("UPDATE records SET created_at = ?, json = json_set(json, '$.createdAt', ?) WHERE type = 'session' AND id = ?").run(createdAt, createdAt, session.id);
  }
  return session.id;
}

/** Every page of the sessions of the core project, forwards. */
function walk(limit: number, filters: SessionListFilters = { projectId: CORE }) {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = pageSessions(admin(), filters, { limit, cursor });
    pages.push(page.items.map((session) => session.id));
    cursor = page.nextCursor;
  } while (cursor && pages.length < 50);
  return pages;
}

describe("keyset pages", () => {
  let ids: string[];
  beforeEach(() => {
    getDb().prepare("DELETE FROM records WHERE type = 'session'").run();
    // Three share one created time: the id breaks the tie.
    ids = ["a", "b", "c"].map((name) => newSession(name, "2026-01-01T00:00:00.000Z"));
    ids.push(newSession("d", "2026-01-02T00:00:00.000Z"), newSession("e", "2026-01-03T00:00:00.000Z"));
  });

  it("show every row once, newest first, with ties on the created time", () => {
    const newestFirst = [...ids].reverse();
    for (const limit of [1, 2, 3, 50]) expect(walk(limit).flat()).toEqual(newestFirst);
    expect(walk(2)).toHaveLength(3);
  });

  it("go back to the page before", () => {
    const first = pageSessions(admin(), { projectId: CORE }, { limit: 2 });
    const second = pageSessions(admin(), { projectId: CORE }, { limit: 2, cursor: first.nextCursor });
    const third = pageSessions(admin(), { projectId: CORE }, { limit: 2, cursor: second.nextCursor });
    expect(first.prevCursor).toBeUndefined();
    expect(third.nextCursor).toBeUndefined();
    const back = pageSessions(admin(), { projectId: CORE }, { limit: 2, cursor: third.prevCursor });
    expect(back.items).toEqual(second.items);
    expect(pageSessions(admin(), { projectId: CORE }, { limit: 2, cursor: back.prevCursor }).items).toEqual(first.items);
  });

  it("give the first page for anything that is not a cursor", () => {
    const first = pageSessions(admin(), { projectId: CORE }, { limit: 2 }).items;
    const bad = [
      "x",
      "%%%",
      Buffer.from("{}").toString("base64url"),
      Buffer.from(JSON.stringify(["n", 0, "2026"])).toString("base64url"),
      Buffer.from(JSON.stringify(["n", 7, "2026", "s"])).toString("base64url"),
      Buffer.from(JSON.stringify(["q", 0, "2026", "s"])).toString("base64url"),
      Buffer.from(JSON.stringify(["n", 0, 1, 2])).toString("base64url"),
      Buffer.from(JSON.stringify(["n", "__proto__", "2026", "s"])).toString("base64url"),
      "a".repeat(10_000)
    ];
    for (const cursor of bad) expect(pageSessions(admin(), { projectId: CORE }, { limit: 2, cursor }).items).toEqual(first);
  });

  it("treat a cursor as a position only: SQL in it is a value, and it names no project", () => {
    const cursor = encodeCursor({ back: false, segment: 0, keys: ["9999", "') OR 1=1 --"] });
    expect(pageSessions(admin(), { projectId: "p-security-audit" }, { cursor }).items).toEqual([]);
  });

  it("filter by the created day, both ends included", () => {
    const { filters } = parseListParams("sessions", { from: "2026-01-02", to: "2026-01-02" });
    expect(pageSessions(admin(), { ...filters, projectId: CORE }, {}).items.map((session) => session.id)).toEqual([ids[3]]);
  });
});

describe("search", () => {
  it("treats %, _ and backslash as ordinary characters", () => {
    newSession("rate 100% done");
    newSession("rate 100 done");
    newSession("snake_case name");
    newSession("snakeXcase name");
    newSession("back\\slash");
    const found = (q: string) => pageSessions(admin(), { projectId: CORE, q }, {}).items.map((session) => session.initialPrompt);
    expect(found("100%")).toEqual(["rate 100% done"]);
    expect(found("snake_case")).toEqual(["snake_case name"]);
    expect(found("k\\s")).toEqual(["back\\slash"]);
    expect(found("' OR '1'='1")).toEqual([]);
  });

  it("does not look into fields the screen does not show", () => {
    const id = newSession("visible prompt");
    getDb()
      .prepare(
        "UPDATE records SET json = json_set(json, '$.claudeSessionId', 'hidden-token-value', '$.logFilePath', '/hidden-log', '$.plan', 'hidden plan') WHERE type = 'session' AND id = ?"
      )
      .run(id);
    for (const q of ["hidden-token-value", "/hidden-log", "hidden plan"]) expect(pageSessions(admin(), { q }, {}).items).toEqual([]);
    appendAutopilotAudit({ projectId: CORE, actor: "autopilot", ruleId: "r", kind: "automatic", summary: "s", outcome: "o", refs: { note: "hidden-ref" } });
    expect(pageAuditEntries(admin(), CORE, { q: "hidden-ref" }, {}).items).toEqual([]);
    // The project's API key lives in its settings record, which no list reads.
    expect(pageProjects(admin(), { q: "rf-p-recursive-core-key" }, {}).items).toEqual([]);
  });
});

describe("list parameters", () => {
  it("drop unknown values and cap the page size", () => {
    const { filters, page } = parseListParams("sessions", {
      status: "nope",
      type: "nope",
      from: "2026-13-01",
      to: "yesterday",
      projectId: "all",
      q: `  ${"x".repeat(500)}  `,
      limit: "100000"
    });
    expect(Object.keys(filters)).toEqual(["q"]);
    expect(filters.q).toHaveLength(100);
    expect(page.limit).toBe(MAX_PAGE_SIZE);
    expect(pageSize(undefined)).toBe(DEFAULT_PAGE_SIZE);
    expect(pageSize(-1)).toBe(DEFAULT_PAGE_SIZE);
    expect(parseListParams("sessions", new URLSearchParams("limit=2.5&status=failed")).filters).toEqual({ status: "failed" });
  });

  it("read a prefixed list's own values only, and name filters without their values", () => {
    const { filters } = parseListParams("attention", { status: "dismissed", att_status: "open", att_q: "secret words" }, "att_");
    expect(filters).toEqual({ status: "open", q: "secret words" });
    expect(filterNames(filters)).toEqual(["status", "q"]);
  });

  it("keep the filters in links", () => {
    expect(listHref("/x", { status: "open", q: "a b&c" }, { prefix: "att_", cursor: "abc", extra: { tab: "one", gone: undefined } })).toBe(
      "/x?tab=one&att_status=open&att_q=a+b%26c&att_cursor=abc"
    );
  });
});
