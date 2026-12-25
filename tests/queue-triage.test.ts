import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { answerDecision, canAnswerDecision } from "@/lib/autonomy/decisions";
import { dispatchApprovedTasks, dispatchProject, queuedTasksFor } from "@/lib/autonomy/dispatcher";
import { triageQueue } from "@/lib/autonomy/queue-triage";
import type { TriageDeps } from "@/lib/autonomy/queue-triage";
import {
  createDocumentationTask,
  createImprovementTaskFromPlaybook,
  createSession,
  findDecisionByKey,
  getImprovementTask,
  getSystemSettings,
  patchImprovementTask,
  patchSession,
  recordSessionReflection,
  updateImprovementTaskStatus
} from "@/lib/mock-db";
import { tasksDelivered } from "@/lib/workflows/steps/process";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { PROJECT, clearQueuedTasks, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir, makeTempDir } from "./temp";

const ADMIN = { id: "u-admin", role: "admin" as const };
const POWER = { id: "u-power", role: "power_user" as const };
const OUTSIDE_POWER = { id: "u-outsider", role: "power_user" as const };
const MEMBER = { id: "u-standard", role: "standard" as const };

const TITLE = "Retry the branch push when GitHub returns a server error";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

let run = 0;
function task(title: string, extra: { detail?: string; projectId?: string; ownerPlaybookId?: string; labels?: string[] } = {}) {
  run += 1;
  return createImprovementTaskFromPlaybook({
    projectId: extra.projectId ?? PROJECT,
    runId: `pr-${run}`,
    title,
    detail: "why",
    recommendation: extra.detail ?? "change it",
    ownerPlaybookId: extra.ownerPlaybookId,
    labels: extra.labels
  })!;
}
const get = (id: string) => getImprovementTask(id)!;

/** A deployed task whose session was integrated at `mergedCommit`. */
function deployedFix(mergedCommit?: string, title = TITLE) {
  const fix = task(title);
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "fix" });
  const now = new Date().toISOString();
  patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: now, updatedAt: now, mergedCommit } });
  patchImprovementTask(fix.id, { status: "deployed", dispatchSessionId: session.id });
  return fix.id;
}

/** A task a session's reflection filed. */
function reflected(baseCommit: string | undefined, createdAt?: string, title = TITLE) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "work" });
  patchSession(session.id, { ...(baseCommit ? { baseCommit } : {}) });
  if (createdAt) {
    // Only the creation time matters for the fallback.
    Object.assign(session, { createdAt });
  }
  const stored = recordSessionReflection(session.id, "reflection", [{ type: "application_update", description: title, proposedChange: "change" }])!;
  return { id: stored.tasks[0].id, sessionId: session.id };
}

beforeEach(() => {
  clearQueuedTasks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("merging duplicates", () => {
  it("merges a newer task into the older one and keeps its text", () => {
    const first = task(TITLE);
    const second = task(`${TITLE} code`);
    expect(triageQueue(PROJECT).merged).toEqual([{ taskId: second.id, intoTaskId: first.id }]);
    expect(get(second.id)).toMatchObject({ status: "rejected", mergedIntoTaskId: first.id, description: `${TITLE} code` });
    expect(get(first.id).status).toBe("queued");
    expect(triageQueue(PROJECT).merged).toEqual([]);
  });

  it("merges fairly similar tasks only when both name the same file", () => {
    const a = "Retry branch push after transient GitHub failures";
    const b = "Retry branch push when the network drops";
    task(a, { detail: "change lib/git-runtime.ts" });
    task(b, { detail: "change lib/github.ts" });
    expect(triageQueue(PROJECT).merged).toEqual([]);
    clearQueuedTasks();
    task(a, { detail: "change lib/git-runtime.ts" });
    task(b, { detail: "also lib/git-runtime.ts" });
    expect(triageQueue(PROJECT).merged).toHaveLength(1);
  });

  it("does not merge short titles that only share a file name", () => {
    task("Fix one in lib/git-runtime.ts", { detail: "Fix one in lib/git-runtime.ts" });
    task("Fix two in lib/git-runtime.ts", { detail: "Fix two in lib/git-runtime.ts" });
    expect(triageQueue(PROJECT).merged).toEqual([]);
  });

  it("never merges across projects, approval, security labels, a kept task or a different type", () => {
    task(TITLE);
    task(`${TITLE} one`, { projectId: "p-security-audit" });
    task(`${TITLE} two`, { ownerPlaybookId: "pb-x" });
    task(`${TITLE} three`, { labels: ["security"] });
    const kept = task(`${TITLE} four`);
    patchImprovementTask(kept.id, { triageKept: true });
    expect(triageQueue(PROJECT).merged).toEqual([]);
  });

  it.each([
    ["carries a plan question", { askPlanApproval: { reasons: ["The larger plan had to ask."] } }],
    ["is planned alone", { planAlone: true }]
  ])("never merges a task that %s into one that does not", (_label, patch) => {
    task(TITLE);
    const second = task(`${TITLE} code`);
    patchImprovementTask(second.id, patch);
    expect(triageQueue(PROJECT).merged).toEqual([]);
    expect(get(second.id).status).toBe("queued");
  });

  it("leaves a requeued task alone", () => {
    task(TITLE);
    const second = task(`${TITLE} code`);
    triageQueue(PROJECT);
    updateImprovementTaskStatus(second.id, "queued");
    expect(get(second.id)).toMatchObject({ status: "queued", triageKept: true });
    expect(get(second.id).mergedIntoTaskId).toBeUndefined();
    expect(triageQueue(PROJECT).merged).toEqual([]);
  });
});

describe("flagging already-fixed tasks", () => {
  const ancestor = (value: boolean | undefined): TriageDeps => ({ isAncestor: () => value });

  it("flags a task whose source session started without the fix, and asks", () => {
    const fixId = deployedFix(COMMIT_A);
    const { id } = reflected(COMMIT_B);
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toEqual([{ taskId: id, fixedByTaskId: fixId }]);
    expect(get(id)).toMatchObject({ status: "queued", suspectedFixedByTaskId: fixId });
    expect(queuedTasksFor(PROJECT).map((entry) => entry.id)).not.toContain(id);
    expect(findDecisionByKey(PROJECT, `close_task:${id}:${fixId}`)).toMatchObject({
      status: "open",
      decision: { action: { type: "close_task", taskId: id, fixedByTaskId: fixId }, options: [{ id: "close" }, { id: "keep" }] }
    });
  });

  const addRule = (id: string) => `Add a builder instruction (${id}) to docs/security/builder-instructions.md`;
  const queuedRule = (id: string) =>
    createDocumentationTask({
      projectId: PROJECT,
      ownerPlaybookId: "pb-s",
      runId: `instructions:${id}`,
      title: addRule(id),
      proposedChange: "Add the rule.",
      docChange: { files: [{ path: "docs/security/builder-instructions.md" }], reason: `Recurring correction (${id})` }
    })!;

  it("does not take the task that built the instruction mechanism as a fix for a proposal", () => {
    deployedFix(COMMIT_A, "Add a builder instruction mechanism so owners can add rules to docs/security/builder-instructions.md");
    queuedRule("ip-10");
    queuedRule("ip-5");
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toEqual([]);
  });

  it("flags only the proposal a deployed task names", () => {
    const fixId = deployedFix(COMMIT_A, addRule("ip-10"));
    const same = queuedRule("ip-10");
    const other = queuedRule("ip-11");
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toEqual([{ taskId: same.id, fixedByTaskId: fixId }]);
    expect(get(other.id).suspectedFixedByTaskId).toBeUndefined();
  });

  it("flags a queued instruction task when a deployed task names the same proposal", () => {
    const title = "Add a builder instruction (ip-10) to docs/security/builder-instructions.md";
    const fixId = deployedFix(COMMIT_A, title);
    const queued = createDocumentationTask({
      projectId: PROJECT,
      ownerPlaybookId: "pb-s",
      runId: "instructions:ip-10",
      title,
      proposedChange: "Add the rule.",
      docChange: { files: [{ path: "docs/security/builder-instructions.md" }], reason: "Recurring correction (ip-10)" }
    })!;
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toEqual([{ taskId: queued.id, fixedByTaskId: fixId }]);
    expect(findDecisionByKey(PROJECT, `close_task:${queued.id}:${fixId}`)).toMatchObject({ status: "open" });
  });

  it("does not flag when the source session already had the fix", () => {
    deployedFix(COMMIT_A);
    reflected(COMMIT_B);
    expect(triageQueue(PROJECT, ancestor(true)).suspected).toEqual([]);
  });

  it("falls back to times when a commit is missing or git cannot say", () => {
    deployedFix(undefined);
    const after = reflected(undefined, undefined);
    // The source session was created after the fix was integrated.
    patchSession(after.sessionId, { createdAt: "2999-01-01T00:00:00.000Z" } as never);
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toEqual([]);
    patchSession(after.sessionId, { createdAt: "2000-01-01T00:00:00.000Z" } as never);
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toHaveLength(1);
  });

  it("uses a week before creation for a task no session raised", () => {
    const fixId = deployedFix(COMMIT_A);
    const stale = task(`${TITLE} code`);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * 24 * 60 * 60_000 });
    try {
      const fresh = task(`${TITLE} again today`);
      const suspected = triageQueue(PROJECT).suspected;
      // Only the one raised within a week of the fix is asked about; the later report is not merged into it.
      expect(suspected).toEqual([{ taskId: stale.id, fixedByTaskId: fixId }]);
      expect(get(fresh.id).status).toBe("queued");
      updateImprovementTaskStatus(stale.id, "rejected");
      const late = task(TITLE);
      expect(triageQueue(PROJECT).suspected.map((entry) => entry.taskId)).not.toContain(late.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks git whether the fix is contained in the source session's base commit", () => {
    // Its own code root: other test files build repositories under the shared one at the same time. The environment
    // pins the root over the stored setting, so it is the variable that has to change.
    const codeRoot = makePassableTempDir("rf-code-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    const repo = join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
    mkdirSync(repo, { recursive: true });
    const identity = ensureProjectUnixIdentity(PROJECT);
    writeDefaultGitIdentity(identity);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd: repo, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", repo]);
    git("commit", "-q", "--allow-empty", "-m", "one");
    const before = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "fix");
    const fixed = git("rev-parse", "HEAD");
    // As root (CI), git runs as the project's user, which refuses a repository it does not own; in production the
    // project's user owns it.
    if (process.getuid?.() === 0) execFileSync("chown", ["-R", `${identity.uid}:${identity.gid}`, join(codeRoot, PROJECT)]);

    deployedFix(fixed);
    reflected(fixed);
    expect(triageQueue(PROJECT, { gitMode: "real" }).suspected).toEqual([]);
    clearQueuedTasks();
    const { id } = reflected(before);
    expect(triageQueue(PROJECT, { gitMode: "real" }).suspected.map((entry) => entry.taskId)).toEqual([id]);
    expect(repo.startsWith(codeRoot)).toBe(true);
  });

  it("frees a task whose question is no longer open, and does not ask it again", () => {
    deployedFix(COMMIT_A);
    const { id } = reflected(COMMIT_B);
    triageQueue(PROJECT, ancestor(false));
    updateImprovementTaskStatus(id, "rejected");
    updateImprovementTaskStatus(id, "queued");
    expect(get(id).suspectedFixedByTaskId).toBeUndefined();
    patchImprovementTask(id, { triageKept: undefined });
    expect(triageQueue(PROJECT, ancestor(false)).suspected).toEqual([]);
  });

  it("is run by dispatch, which leaves the flagged task and survives a triage error", async () => {
    deployedFix(COMMIT_A);
    const { id } = reflected(undefined);
    patchSession(get(id).sourceSessionId, { createdAt: "2000-01-01T00:00:00.000Z" } as never);
    expect(await dispatchProject(PROJECT)).toMatchObject({ status: "idle", code: "nothing_queued" });
    expect(await dispatchApprovedTasks([id])).toMatchObject({ status: "idle" });
    expect(get(id)).toMatchObject({ status: "queued", suspectedFixedByTaskId: expect.any(String) });
  });
});

describe("cases an independent review found", () => {
  it("lets a workflow follow a task triage merged to the one that carries the work", () => {
    const first = task(TITLE);
    const second = task(`${TITLE} code`);
    triageQueue(PROJECT);
    const check = () =>
      tasksDelivered({ run: { states: { fix: { data: { taskIds: [second.id] } } } }, step: { needs: ["fix"] } } as never);
    expect(check()).toMatchObject({ status: "waiting" });
    patchImprovementTask(first.id, { status: "deployed" });
    expect(check()).toMatchObject({ status: "done", outcome: "pass" });
  });

  const notContained: TriageDeps = { isAncestor: () => false };

  it("asks about starting a task again when it was held after that question was answered", async () => {
    setPolicy("guided");
    const first = task("Add a dark mode switch to the settings page");
    const asked = await dispatchProject(PROJECT);
    expect(asked).toMatchObject({ status: "asked" });
    deployedFix(COMMIT_A, "Add a dark mode switch to the settings page code");
    const fixId = triageQueue(PROJECT).suspected[0]!.fixedByTaskId;
    const dispatchId = (asked as { decisionIds: string[] }).decisionIds[0]!;
    await answerDecision({ itemId: dispatchId, user: ADMIN, optionId: "approve" });
    await answerDecision({ itemId: findDecisionByKey(PROJECT, `close_task:${first.id}:${fixId}`)!.id, user: ADMIN, optionId: "keep" });
    const again = await dispatchProject(PROJECT);
    expect(again).toMatchObject({ status: "asked" });
    expect((again as { decisionIds: string[] }).decisionIds[0]).not.toBe(dispatchId);
  });

  it("does not merge a report raised after a fix into a task that the fix may have solved", () => {
    const old = reflected(COMMIT_A);
    deployedFix(COMMIT_B, `${TITLE} code`);
    const later = reflected(COMMIT_B);
    const result = triageQueue(PROJECT, { isAncestor: (_project, _commit, base) => base === COMMIT_B });
    expect(result.suspected.map((entry) => entry.taskId)).toEqual([old.id]);
    expect(get(later.id).status).toBe("queued");
  });

  it("never merges documentation changes, opposite changes or an urgent task", () => {
    const docs = (title: string) => {
      const created = createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: "pb-s", runId: "pr-d", title, proposedChange: "c", docChange: { path: "docs/x.md", reason: "r" } as never })!;
      return created.id;
    };
    docs("Update Security documents: Document the sandbox rule");
    docs("Update Security documents: Document the token rule");
    task("Cache the session tokens between page requests");
    task("Do not cache the session tokens between page requests");
    task("Add the retry step to webhook delivery");
    task("Remove the retry step from webhook delivery");
    task("Restore the broken nightly export job");
    const urgent = task("Restore the broken nightly export job now");
    patchImprovementTask(urgent.id, { priority: 100 });
    expect(triageQueue(PROJECT).merged).toEqual([]);
  });

  it("does not merge into a task nobody will work on", () => {
    const stuck = task(TITLE);
    patchImprovementTask(stuck.id, { status: "approved" });
    const stale = task("Sort the audit list by date on the project page");
    patchImprovementTask(stale.id, { dispatchSessionId: "s-gone" });
    task(`${TITLE} code`);
    task("Sort the audit list by date on the project page again");
    expect(triageQueue(PROJECT).merged).toEqual([]);
  });

  it("does not close a task over a fix that is no longer deployed", async () => {
    const fixId = deployedFix(COMMIT_A);
    const { id } = reflected(COMMIT_B);
    triageQueue(PROJECT, notContained);
    patchImprovementTask(fixId, { status: "rejected" });
    await answerDecision({ itemId: findDecisionByKey(PROJECT, `close_task:${id}:${fixId}`)!.id, user: ADMIN, optionId: "close" });
    expect(get(id).status).toBe("queued");
  });
});

describe("answering close_task", () => {
  function flagged() {
    const fixId = deployedFix(COMMIT_A);
    const { id } = reflected(COMMIT_B);
    triageQueue(PROJECT, { isAncestor: () => false });
    return { id, fixId, item: findDecisionByKey(PROJECT, `close_task:${id}:${fixId}`)! };
  }

  it("refuses non-members and standard members before anything changes", async () => {
    const { id, fixId, item } = flagged();
    for (const user of [OUTSIDE_POWER, MEMBER]) {
      expect(canAnswerDecision(user, item)).toBe(false);
      expect(await answerDecision({ itemId: item.id, user, optionId: "close" })).toEqual({ ok: false, error: "forbidden" });
    }
    expect(get(id)).toMatchObject({ status: "queued", suspectedFixedByTaskId: fixId });
    expect(findDecisionByKey(PROJECT, `close_task:${id}:${fixId}`)?.status).toBe("open");
    expect(canAnswerDecision(POWER, item)).toBe(true);
    expect(canAnswerDecision(ADMIN, item)).toBe(true);
  });

  it("Close rejects the task as fixed", async () => {
    const { id, fixId, item } = flagged();
    await answerDecision({ itemId: item.id, user: POWER, optionId: "close" });
    expect(get(id)).toMatchObject({ status: "rejected", closedAsFixedByTaskId: fixId });
    expect(get(id).suspectedFixedByTaskId).toBeUndefined();
  });

  it("Keep returns it to the queue for good", async () => {
    const { id, item } = flagged();
    await answerDecision({ itemId: item.id, user: POWER, optionId: "keep" });
    expect(get(id)).toMatchObject({ status: "queued", triageKept: true });
    expect(get(id).suspectedFixedByTaskId).toBeUndefined();
    expect(triageQueue(PROJECT, { isAncestor: () => false }).suspected).toEqual([]);
  });

  it("does nothing once the task has moved on", async () => {
    const { id, item } = flagged();
    patchImprovementTask(id, { status: "testing" });
    const result = await answerDecision({ itemId: item.id, user: ADMIN, optionId: "close" });
    expect(result).toMatchObject({ ok: true, outcome: expect.stringContaining("nothing to do") });
    expect(get(id).status).toBe("testing");
  });
});
