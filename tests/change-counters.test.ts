/** The counters open pages poll: what bumps them, who sees which, and the route that is the only way to read them. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));

import { GET } from "@/app/api/changes/route";
import { loginWithInternalOAuth } from "@/lib/auth";
import { getDb } from "@/lib/db/connection";
import {
  answerDecisionItem,
  createAttentionItem,
  createDecisionItem,
  createFeedbackRecord,
  createImprovementTaskFromPlaybook,
  createPlaybookRun,
  createProject,
  createSession,
  deletePlaybook,
  deleteProjectWithOptions,
  patchSession,
  readChangeVersion,
  resolveAttentionItem,
  updatePlaybookRun
} from "@/lib/mock-db";
import { makePlaybook } from "./playbooks-helpers";

const CORE = "p-recursive-core";

const counters = (projectId: string) =>
  (getDb().prepare("SELECT key, value FROM metadata WHERE key IN (?, ?) ORDER BY key").all(`changes:${projectId}`, `changes_members:${projectId}`) as Array<{ key: string; value: string }>);
const open = (projectId = CORE) => Number(counters(projectId).find((row) => row.key === `changes:${projectId}`)?.value ?? 0);
const members = (projectId = CORE) => Number(counters(projectId).find((row) => row.key === `changes_members:${projectId}`)?.value ?? 0);

/** How much the watched counter of CORE grew while `write` ran. */
function bumps(write: () => unknown): number {
  const before = open();
  write();
  return open() - before;
}

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
});

describe("change counters", () => {
  it("counts every write of a session, attention item, decision and playbook run", () => {
    let sessionId = "";
    expect(bumps(() => (sessionId = createSession({ projectId: CORE, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "x" }).id))).toBeGreaterThan(0);
    expect(bumps(() => patchSession(sessionId, { waitReason: "later" }))).toBe(1);

    let itemId = "";
    expect(bumps(() => (itemId = createAttentionItem({ projectId: CORE, severity: "info", title: "t", detail: "d" }).item.id))).toBe(1);
    expect(bumps(() => resolveAttentionItem(itemId, "acknowledged", "u-admin"))).toBe(1);

    let decisionId = "";
    const decision = { kind: "plan_approval", question: "q", options: [], dedupeKey: "k", asker: { type: "system" } } as never;
    expect(bumps(() => (decisionId = createDecisionItem({ projectId: CORE, severity: "info", title: "t", detail: "d", decision }).id))).toBe(1);
    expect(bumps(() => answerDecisionItem(decisionId, { optionId: "a", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() } as never))).toBe(1);

    const playbook = makePlaybook({ name: "Watcher", projectId: CORE });
    let runId = "";
    expect(bumps(() => (runId = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!.id))).toBe(1);
    expect(bumps(() => updatePlaybookRun(runId, { status: "completed" }))).toBe(1);
    // A delete counts too: deleting the playbook deletes its run.
    expect(bumps(() => deletePlaybook(playbook.id))).toBe(1);
  });

  it("does not count other record types", () => {
    const playbook = makePlaybook({ name: "Watcher", projectId: CORE });
    expect(
      bumps(() => {
        createImprovementTaskFromPlaybook({ projectId: CORE, runId: "pr-x", title: "t", detail: "d", recommendation: "r" });
        createFeedbackRecord({ userId: "u-admin", projectId: CORE, subjectType: "page", subjectId: "x", rating: "bad", comment: "c", pagePath: "/" });
        makePlaybook({ name: "Another", projectId: CORE });
      })
    ).toBe(0);
    expect(playbook.id).toBeTruthy();
  });

  it("reports a project's changes only to those who may see it, and members-only changes only to members", () => {
    const secret = createProject({ name: "Secret", description: "d", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    const dev = readChangeVersion("u-standard");
    const admin = readChangeVersion("u-admin");
    createSession({ projectId: secret, userId: "u-nobody", agentId: "a-fullstack", initialPrompt: "x" });
    expect(readChangeVersion("u-standard")).toEqual(dev);
    expect(readChangeVersion("u-admin").changes).toBeGreaterThan(admin.changes);

    const before = readChangeVersion("u-admin");
    createAttentionItem({ projectId: secret, severity: "info", title: "hidden", detail: "d", membersOnly: true });
    expect(members(secret)).toBe(1);
    expect(readChangeVersion("u-admin")).toEqual(before);

    const core = readChangeVersion("u-standard").changes;
    createAttentionItem({ projectId: CORE, severity: "info", title: "for members", detail: "d", membersOnly: true });
    expect(readChangeVersion("u-standard").changes).toBe(core + 1);
    expect(members()).toBe(1);
    expect(readChangeVersion("u-nobody-at-all")).toEqual({ changes: 0, projects: 0 });
  });

  it("forgets a deleted project's counters", async () => {
    const project = createProject({ name: "Gone", description: "d", githubOrg: "acme", createdByUserId: "u-admin" });
    createSession({ projectId: project.id, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "x" });
    createAttentionItem({ projectId: project.id, severity: "info", title: "t", detail: "d", membersOnly: true });
    expect(counters(project.id)).toHaveLength(2);
    const projects = readChangeVersion("u-admin").projects;
    const result = await deleteProjectWithOptions({ projectId: project.id, actorUserId: "u-admin", projectNameConfirmation: "Gone", deleteRepositories: false, gitMode: "mock" });
    expect(result.ok).toBe(true);
    expect(counters(project.id)).toEqual([]);
    expect(readChangeVersion("u-admin").projects).toBe(projects - 1);
  });
});

describe("GET /api/changes", () => {
  it("refuses an anonymous caller", async () => {
    const response = await GET();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("answers numbers only, for the signed-in user's own scope", async () => {
    expect(await loginWithInternalOAuth("dev", "dev")).toBeTruthy();
    createSession({ projectId: CORE, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "private words" });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(readChangeVersion("u-standard"));
    expect(readChangeVersion("u-standard").projects).toBe(1);
  });
});
