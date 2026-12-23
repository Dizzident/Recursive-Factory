/**
 * 20,000 records of each busy type: every list returns one page, parses no more rows than that page needs, stays within
 * a generous time budget and is answered from its index, never by scanning the whole table.
 *
 * Text search is unindexed LIKE, so it is only measured narrowed by project and type (a stated limit).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { attentionScope, managerScope, memberScope, pipelineScope } from "@/lib/list-scope";
import {
  countAttentionItems,
  countImprovementTasks,
  countOpenAttentionForUser,
  countSessions,
  listUsers,
  pageAttentionItems,
  pageAuditEntries,
  pageImprovementTasks,
  pageInstructionProposals,
  pageInvestigations,
  pagePlaybookRuns,
  pageSessions,
  pageThreadMessages,
  pageWorkflowRuns,
  sumClaudeUsage
} from "@/lib/mock-db";
import type { Page } from "@/lib/list-query";

const COUNT = 20_000;
const BUDGET_MS = 750;
const CORE = "p-recursive-core";
const PROJECTS = [CORE, "p-security-audit", "p-third", "p-fourth"];

const at = (index: number) => new Date(Date.UTC(2025, 0, 1) + index * 60_000).toISOString();
const pick = <T,>(values: T[], index: number) => values[index % values.length]!;

function seed() {
  const insert = getDb().prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)");
  const put = (type: string, id: string, index: number, value: Record<string, unknown>) =>
    insert.run(type, id, JSON.stringify({ id, createdAt: at(index), updatedAt: at(index), ...value }), at(index), at(index));
  getDb().transaction(() => {
    for (let i = 0; i < COUNT; i += 1) {
      const projectId = pick(PROJECTS, i);
      const queuedUpdate = i % 100 === 0;
      put("improvement_task", `it-x${i}`, i, {
        projectId,
        sourceSessionId: "playbook-run:x",
        type: queuedUpdate ? "playbook_update" : "application_update",
        status: queuedUpdate || i % 50 === 1 ? "queued" : "deployed",
        ...(queuedUpdate ? { proposalId: `pp-x${i}` } : {}),
        description: `task ${i}`,
        proposedChange: "change",
        reflectionText: "reflection"
      });
      if (queuedUpdate) put("playbook_proposal", `pp-x${i}`, i, { projectId, playbookId: "pb-x", grade: { priority: i % 97 }, status: "pending" });
      put("session", `s-x${i}`, i, { projectId, status: i % 10 === 0 ? "failed" : "completed", type: "improvement", agentId: "a-fullstack", initialPrompt: `prompt ${i}` });
      put("autopilot_audit", `au-x${i}`, i, { projectId, kind: "automatic", ruleId: "r", actor: "autopilot", summary: `entry ${i}`, outcome: "done" });
      put("claude_usage", `cu-x${i}`, i, { projectId, refId: `s-x${i}`, costUsd: 0.01, source: "session" });
      put("instruction_proposal", `ip-x${i}`, i, { projectId: CORE, ownerPlaybookId: i % 2 === 0 ? "pb-x" : "pb-y", status: "open", rule: `rule ${i}`, occurrences: [] });
      put("playbook_run", `pr-x${i}`, i, { projectId: CORE, playbookId: i % 2 === 0 ? "pb-x" : "pb-y", status: "completed", trigger: "schedule" });
      put("workflow_message", `wm-x${i}`, i, { projectId: CORE, runId: `wr-x${i % 10}`, seq: Math.floor(i / 10) + 1, role: "x", kind: "note", summary: `message ${i}` });
      put("attention_item", `at-x${i}`, i, { projectId, status: i % 4 === 0 ? "open" : "acknowledged", severity: pick(["info", "warning", "critical"], i), title: `item ${i}`, detail: "d" });
      // Not in the list of busiest types, but listed: a smaller set.
      if (i % 10 === 0) put("workflow_run", `wr-y${i}`, i, { projectId, templateKey: "new-feature", status: "completed", title: `run ${i}` });
      if (i % 10 === 0) put("investigation", `inv-x${i}`, i, { projectId, status: "completed", scope: "parent_repo", query: `query ${i}` });
    }
  })();
}

interface Statement {
  sql: string;
  params: unknown[];
}

/** Runs `work`, returning its result, the queries it sent, how many stored rows it parsed and how long it took. */
function measure<T>(work: () => T) {
  const db = getDb();
  const statements: Statement[] = [];
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    return new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown;
        if (typeof value !== "function") return value;
        return (...params: unknown[]) => {
          if (property === "all" || property === "get") statements.push({ sql, params });
          return (value as (...args: unknown[]) => unknown).apply(target, params);
        };
      }
    });
  }) as typeof db.prepare);
  const parse = JSON.parse;
  let parsed = 0;
  const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    // Stored records are objects with an id; cursors and id lists are arrays.
    if (typeof text === "string" && text.startsWith("{")) parsed += 1;
    return parse(text, reviver) as unknown;
  });
  const started = performance.now();
  try {
    const result = work();
    return { result, statements, parsed, ms: performance.now() - started };
  } finally {
    spy.mockRestore();
    parseSpy.mockRestore();
  }
}

/** The plan lines of every query sent against `records`. */
function plans(statements: Statement[]): string[] {
  return statements
    .filter((statement) => statement.sql.includes("FROM records r WHERE r.type"))
    .flatMap((statement) =>
      (getDb().prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...(statement.params as never[])) as Array<{ detail: string }>).map((row) => row.detail)
    );
}

function expectIndexed(statements: Statement[], ...indexes: string[]) {
  const lines = plans(statements);
  for (const index of indexes) {
    expect(lines.join("\n")).toContain(`idx_list_${index}`);
  }
  // "SCAN r" without "USING" is a full table scan.
  expect(lines.filter((line) => /^SCAN (r|s|p)\b(?!.* USING )/.test(line))).toEqual([]);
}

function expectOnePage(name: string, work: () => Page<unknown>, indexes: string[], size = 50) {
  const measured = measure(work);
  const page = measured.result;
  expect(page.items.length, name).toBe(size);
  // One row beyond the page tells whether there is a next one.
  expect(measured.parsed, name).toBeLessThanOrEqual(size + 1);
  expect(measured.ms, name).toBeLessThan(BUDGET_MS);
  expectIndexed(measured.statements, ...indexes);
  // The index gives the order, so nothing is collected and sorted first. The one exception is the queue of playbook
  // updates, ordered by each proposal's grade: it sorts the queued updates only.
  if (!name.startsWith("tasks") && !name.startsWith("queued") && !name.startsWith("deployed") && !name.startsWith("search")) {
    expect(plans(measured.statements).filter((line) => line.includes("TEMP B-TREE")), name).toEqual([]);
  }
  return page;
}

function expectCount(name: string, work: () => number, expected: number, ...indexes: string[]) {
  const measured = measure(work);
  expect(measured.result, name).toBe(expected);
  expect(measured.parsed, name).toBeLessThanOrEqual(10);
  expect(measured.ms, name).toBeLessThan(BUDGET_MS);
  expectIndexed(measured.statements, ...indexes);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("lists stay bounded with 20,000 records of each busy type", () => {
  it("returns one indexed page, and counts without loading rows", { timeout: 120_000 }, () => {
    seed();
    const users = listUsers();
    const admin = users.find((user) => user.username === "admin")!;
    const dev = users.find((user) => user.username === "dev")!;
    const pipeline = pipelineScope(admin);
    const member = memberScope(admin);
    const oneProject = memberScope(dev);
    const inbox = attentionScope(admin);
    const manager = managerScope(admin);

    const first = expectOnePage("tasks", () => pageImprovementTasks(pipeline, {}, {}), ["task_type_status"]);
    // The first page is the queued playbook updates, the next ones run on into the other tasks.
    expectOnePage("tasks, page 2", () => pageImprovementTasks(pipeline, {}, { cursor: first.nextCursor }), ["task_type_status"]);
    expectOnePage("deployed tasks", () => pageImprovementTasks(pipeline, { status: "deployed" }, {}), ["task_status"]);
    expectOnePage("queued tasks", () => pageImprovementTasks(pipeline, { status: "queued" }, {}), ["task_"]);
    expectOnePage("tasks of one project", () => pageImprovementTasks(pipeline, { projectId: CORE }, {}), ["task_"]);
    expectCount("queued count", () => countImprovementTasks(pipeline, { status: "queued" }), 601, "task_status");

    const sessions = expectOnePage("sessions", () => pageSessions(member, { projectId: CORE }, {}), ["session_project"]);
    expectOnePage("sessions, page 2", () => pageSessions(member, { projectId: CORE }, { cursor: sessions.nextCursor }), ["session_project"]);
    expectOnePage("sessions of all my projects", () => pageSessions(member, {}, {}), ["session_created"]);
    expectCount("failed sessions", () => countSessions(oneProject, { status: "failed" }), COUNT / 20, "session_status");

    expectOnePage("audit", () => pageAuditEntries(member, CORE, {}, {}), ["audit_project"]);
    const corrections = expectOnePage("instruction proposals", () => pageInstructionProposals(manager, "pb-x", {}), ["instruction_owner"]);
    expectOnePage("instruction proposals, page 2", () => pageInstructionProposals(manager, "pb-x", { cursor: corrections.nextCursor }), ["instruction_owner"]);
    expectOnePage("playbook runs", () => pagePlaybookRuns(manager, "pb-x", {}, {}), ["run_playbook"]);
    const thread = expectOnePage("thread", () => pageThreadMessages(oneProject, "wr-x3", {}, {}), ["message_run"]);
    expectOnePage("thread, page 2", () => pageThreadMessages(oneProject, "wr-x3", {}, { cursor: thread.nextCursor }), ["message_run"]);
    expectOnePage("workflow runs", () => pageWorkflowRuns(oneProject, CORE, {}, {}), ["workflow_project"]);
    expectOnePage("investigations", () => pageInvestigations(member, {}, {}), ["investigation_"]);

    const attention = expectOnePage("attention", () => pageAttentionItems(inbox, { status: "open" }, {}), ["attention_status"]);
    expectOnePage("attention, page 2", () => pageAttentionItems(inbox, { status: "open" }, { cursor: attention.nextCursor }), ["attention_status"]);
    expectCount("open attention", () => countAttentionItems(inbox, { status: "open" }), COUNT / 4, "attention_");
    expectCount("layout badge", () => countOpenAttentionForUser("u-standard"), COUNT / 4, "attention_");

    expectOnePage("search, narrowed", () => pageImprovementTasks(pipeline, { projectId: CORE, type: "application_update", q: "task" }, {}), ["task_"]);

    const spent = measure(() => sumClaudeUsage(CORE, at(0), ["s-x0", "s-x4"]));
    expect(spent.result).toBeCloseTo(0.02);
    expect(spent.ms).toBeLessThan(BUDGET_MS);
    expectIndexed(spent.statements, "usage_ref");
  });
});
