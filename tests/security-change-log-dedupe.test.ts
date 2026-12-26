import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

// An answered question continues with the real planner and agent start: these keep every such call away from a real `claude`.
vi.mock("@/lib/claude/one-shot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/one-shot")>()),
  runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" }))
}));
vi.mock("@/lib/claude/background-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/background-runtime")>()),
  startAgentInBackground: vi.fn(async () => ({ ok: false, reason: "no agent in tests" }))
}));

import * as decisions from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { dispatchApprovedTasks, dispatchProject } from "@/lib/autonomy/dispatcher";
import {
  answerDecisionItem,
  createDocumentationTask,
  findDecisionByKey,
  getAttentionItem,
  getImprovementTask,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listAutopilotAudit,
  listImprovementTasks,
  listPlaybooks,
  listSessionsForProject,
  patchImprovementTask,
  patchSession,
  updateImprovementTaskStatus
} from "@/lib/mock-db";
import { changeLogLineFor, closeRecordedSecurityTasks, recordSecurityChanges } from "@/lib/playbooks/owner-review";
import type { OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { JUDGED, PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

const answerDecision: typeof decisions.answerDecision = (input) => decisions.answerDecision(input);
const requestDecision: typeof decisions.requestDecision = (draft) => decisions.requestDecision(draft);
const LOG = "docs/security/change-log.md";
const ADMIN = { id: "u-admin", role: "admin" as const };

let root: string;
let repo: string;

/** As root (CI), git runs as the project's user, which refuses a repository it does not own. */
function giveToProjectUser() {
  if (process.getuid?.() !== 0) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  execFileSync("chown", ["-R", `${uid}:${gid}`, join(root, PROJECT)]);
}

function git(...args: string[]) {
  return execFileSync("git", ["-c", "safe.directory=*", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", repo, ...args], { encoding: "utf8" });
}

function writeLog(content: string) {
  mkdirSync(dirname(join(repo, LOG)), { recursive: true });
  writeFileSync(join(repo, LOG), content);
}

/** Commits the change log on the checked-out branch. */
function commitLog(content: string) {
  writeLog(content);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "log");
  giveToProjectUser();
}

function initRepository() {
  mkdirSync(repo, { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  execFileSync("git", ["init", "-q", "-b", "rf/integration", repo]);
  giveToProjectUser();
}

const entry = (sessionId: string) => `- 2026-12-23, ${sessionId}: a security change; acceptable.`;
const logWith = (...lines: string[]) => `# Security change log\n\n${lines.join("\n")}\n`;

function security() {
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  return listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.name === "Security")!;
}

function approval(): OwnerDecisionSummary {
  return { ownerId: security().id, ownerName: "Security", decision: "approve", summary: "Fine.", files: ["Dockerfile"] };
}

function recordTask(sessionId: string, title = `Record security change from ${sessionId} in the security change log`) {
  return createDocumentationTask({
    projectId: PROJECT,
    ownerPlaybookId: security().id,
    runId: sessionId,
    title,
    proposedChange: "Add one line.",
    docChange: { files: [{ path: LOG, unifiedDiff: "(append)" }], reason: "Accepted security change" },
    labels: ["security"]
  })!.id;
}

const get = (id: string) => getImprovementTask(id)!;
const events = (id: string) => listAutopilotAudit(PROJECT).filter((event) => event.summary.startsWith(`Closed ${id}:`));
const question = (id: string) => findDecisionByKey(PROJECT, `recorded_change:${id}`);
const newRecordTasks = (sessionId: string) => listImprovementTasks("queued").filter((task) => task.description.includes(sessionId));

const plan = async () => ({
  ok: true as const,
  text: JSON.stringify({ summary: "s", steps: ["Add one line"], filesToModify: [{ path: LOG, change: "add" }], newRepositories: [], assumptions: [] }),
  costUsd: 0.01
});
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const deps = { gitMode: "real" as const, planRunner: plan, startAgent: startAgent as never };

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("autonomous");
  startAgent.mockClear();
  vi.mocked(runClaudeOneShot).mockClear();
  root = makePassableTempDir("rf-code-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
  vi.stubEnv("RF_PROCESS_TASK_PERCENT", "100"); // the share of process work is tested in process-share.test.ts
  repo = join(root, PROJECT, "repo");
});

afterEach(() => vi.unstubAllEnvs());

describe("finding a session's line", () => {
  it("counts only an entry at the start of a line, of exactly that session", () => {
    expect(changeLogLineFor(logWith(entry("s-12")), "s-12")).toBe(entry("s-12"));
    for (const content of [
      entry("s-128"),
      `- 2026-12-23, s-99: follows up ${entry("s-12")}`,
      "- 2026-12-23, s-99: what s-12: changed",
      `  ${entry("s-12")}`,
      "- 2026-12-23, s-12:",
      "- 2026-12-23, s.12: x"
    ]) {
      expect(changeLogLineFor(logWith(content), "s-12"), content).toBeUndefined();
    }
    expect(changeLogLineFor(logWith(entry("s-12")), "s-128")).toBeUndefined();
    expect(changeLogLineFor(logWith(entry("s-12")), "s.12")).toBeUndefined();
  });
});

describe("when the record task would be created", () => {
  const record = (sessionId: string) => recordSecurityChanges(sessionId, [approval()], { gitMode: "real" });

  it("creates none when the integration branch has the line, and records why", () => {
    const { id } = executingSession();
    initRepository();
    commitLog(logWith(entry(id)));
    expect(record(id)).toEqual([]);
    expect(newRecordTasks(id)).toEqual([]);
    expect(listAutopilotAudit(PROJECT).find((event) => event.summary === `No task to record the security change of ${id}`)?.outcome).toContain(entry(id));
  });

  it.each([
    ["the id only mentioned in another entry", (id: string) => commitLog(logWith(`- 2026-12-23, s-other: follows ${id}: more.`))],
    ["a line only in the worktree", (id: string) => (commitLog(logWith()), writeLog(logWith(entry(id))))],
    ["a line only on another branch", (id: string) => (commitLog(logWith()), git("checkout", "-q", "-b", "other"), commitLog(logWith(entry(id))))],
    ["no change log", () => git("commit", "-q", "--allow-empty", "-m", "x")],
    ["no integration branch", (id: string) => (commitLog(logWith(entry(id))), git("branch", "-m", "main"))]
  ])("creates the task with %s", (_name, prepare) => {
    const { id } = executingSession();
    initRepository();
    prepare(id);
    giveToProjectUser();
    expect(record(id)).toHaveLength(1);
  });

  it("creates the task when there is no checkout", () => {
    const { id } = executingSession();
    expect(record(id)).toHaveLength(1);
  });
});

describe("before a queued record task is dispatched", () => {
  beforeEach(() => initRepository());

  it("closes it with a note and starts nothing", async () => {
    const id = recordTask("s-12");
    commitLog(logWith(entry("s-12")));
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "idle", code: "nothing_queued" });
    expect(get(id).status).toBe("rejected");
    expect(events(id)).toHaveLength(1);
    expect(events(id)[0].outcome).toContain(entry("s-12"));
    expect(startAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["another session's line, s-128 for s-12", logWith(entry("s-128"))],
    ["only a mention", logWith("- 2026-12-23, s-99: follows s-12: more.")]
  ])("keeps it with %s", (_name, content) => {
    const id = recordTask("s-12");
    commitLog(content);
    expect(closeRecordedSecurityTasks(PROJECT, "real")).toEqual({ held: [], decisionIds: [] });
    expect(get(id).status).toBe("queued");
  });

  it("keeps it when the log cannot be read", () => {
    const id = recordTask("s-12");
    closeRecordedSecurityTasks(PROJECT, "real");
    expect(get(id).status).toBe("queued");
    expect(question(id)).toBeUndefined();
  });

  // The limit threat-model gap 45 states: `runAsProjectUser` sets no `maxBuffer`, so Node's 1 MiB default applies.
  it.each([
    ["reads a log of exactly 1,048,576 bytes and closes the task", 0, "rejected"],
    ["keeps the task when the log is one byte longer", 1, "queued"]
  ])("%s", (_name, extra, status) => {
    const id = recordTask("s-12");
    const start = logWith(entry("s-12"));
    commitLog(start + "x".repeat(1_048_576 - Buffer.byteLength(start) + extra));
    closeRecordedSecurityTasks(PROJECT, "real");
    expect(get(id).status).toBe(status);
    expect(question(id)).toBeUndefined();
  });

  it("leaves a task with another title alone", () => {
    const id = recordTask("s-12", "Record the security changes of s-12 and s-13");
    commitLog(logWith(entry("s-12")));
    closeRecordedSecurityTasks(PROJECT, "real");
    expect(get(id).status).toBe("queued");
    expect(question(id)).toBeUndefined();
  });

  it("asks once about a task a person requeued, and runs it when they say so", async () => {
    const id = recordTask("s-12");
    updateImprovementTaskStatus(id, "rejected");
    updateImprovementTaskStatus(id, "queued");
    commitLog(logWith(entry("s-12")));
    await dispatchProject(PROJECT, deps);
    await dispatchProject(PROJECT, deps);
    expect(get(id)).toMatchObject({ status: "queued", dispatchState: "blocked" });
    expect(events(id)).toEqual([]);
    expect(question(id)?.status).toBe("open");
    expect(startAgent).not.toHaveBeenCalled();

    // The answered question continues to dispatch, where the fake Claude above stops it: what counts is that it got there.
    await answerDecision({ itemId: question(id)!.id, user: ADMIN, optionId: "approve" });
    expect(get(id).status).toBe("queued");
    expect(get(id).dispatchState).toBeUndefined();
    expect(runClaudeOneShot).toHaveBeenCalled();
    expect(closeRecordedSecurityTasks(PROJECT, "real", [id])).toEqual({ held: [], decisionIds: [] });
  });

  it("asks instead of closing or starting on an approved dispatch", async () => {
    const id = recordTask("s-12");
    commitLog(logWith(entry("s-12")));
    const result = await dispatchApprovedTasks([id], deps);
    expect(result).toMatchObject({ status: "asked", code: "decision_pending", decisionIds: [question(id)!.id] });
    expect(get(id)).toMatchObject({ status: "queued", dispatchState: "blocked" });
    expect(listSessionsForProject(PROJECT).some((session) => session.dispatchedTaskIds?.includes(id))).toBe(false);
    expect(startAgent).not.toHaveBeenCalled();

    // Still not closed by a later pass, and a rejection leaves it declined.
    await dispatchProject(PROJECT, deps);
    expect(get(id).status).toBe("queued");
    await answerDecision({ itemId: question(id)!.id, user: ADMIN, optionId: "reject" });
    expect(get(id)).toMatchObject({ status: "queued", dispatchState: "declined" });
  });

  it("holds an approved record task and asks while the log cannot be read, and runs it when the person says so", async () => {
    // A checkout with no integration branch commit, so there is no change log to read.
    const id = recordTask("s-12");
    const result = await dispatchApprovedTasks([id], deps);
    expect(result).toMatchObject({ status: "asked", code: "decision_pending", decisionIds: [question(id)!.id] });
    expect(question(id)!.detail).toContain("could not check");
    expect(get(id)).toMatchObject({ status: "queued", dispatchState: "blocked" });
    expect(listSessionsForProject(PROJECT).some((session) => session.dispatchedTaskIds?.includes(id))).toBe(false);
    expect(runClaudeOneShot).not.toHaveBeenCalled();
    expect(startAgent).not.toHaveBeenCalled();

    await answerDecision({ itemId: question(id)!.id, user: ADMIN, optionId: "approve" });
    expect(get(id).dispatchState).toBeUndefined();
    expect(runClaudeOneShot).toHaveBeenCalled();
  });

  it("holds a touched record task on automatic dispatch while the log cannot be read, and asks", async () => {
    const id = recordTask("s-12");
    updateImprovementTaskStatus(id, "rejected");
    updateImprovementTaskStatus(id, "queued");
    await dispatchProject(PROJECT, deps);
    await dispatchProject(PROJECT, deps);
    expect(get(id)).toMatchObject({ status: "queued", dispatchState: "blocked" });
    expect(question(id)?.status).toBe("open");
    expect(question(id)!.detail).toContain("could not check");
    expect(listSessionsForProject(PROJECT).some((session) => session.dispatchedTaskIds?.includes(id))).toBe(false);
    expect(runClaudeOneShot).not.toHaveBeenCalled();
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("runs an untouched record task on automatic dispatch as before while the log cannot be read", async () => {
    const id = recordTask("s-12");
    // Planning with real git needs a default branch; there is still no integration branch commit.
    git("commit", "-q", "--allow-empty", "-m", "x");
    git("branch", "-m", "main");
    giveToProjectUser();
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "dispatched", taskIds: [id] });
    expect(question(id)).toBeUndefined();
  });

  it.each([
    ["an approved dispatch", (id: string) => dispatchApprovedTasks([id], deps)],
    ["an automatic pass over a touched task", (id: string) => (patchImprovementTask(id, { triageKept: true }), dispatchProject(PROJECT, deps))]
  ])("asks, and starts nothing, when the check throws on %s", async (_name, dispatch) => {
    const id = recordTask("s-12");
    commitLog(logWith(entry("s-12")));
    const failing = vi.spyOn(decisions, "requestDecisionAgain").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await dispatch(id);
    failing.mockRestore();
    expect(question(id)?.status).toBe("open");
    expect(question(id)!.detail).toContain("could not check");
    expect(get(id)).toMatchObject({ status: "queued", dispatchState: "blocked" });
    expect(listSessionsForProject(PROJECT).some((session) => session.dispatchedTaskIds?.includes(id))).toBe(false);
  });

  it.each([
    ["an approved dispatch", (id: string) => dispatchApprovedTasks([id], deps)],
    ["an automatic pass over a touched task", (id: string) => (patchImprovementTask(id, { triageKept: true }), dispatchProject(PROJECT, deps))]
  ])("raises an attention item when it cannot even ask, on %s", async (_name, dispatch) => {
    const id = recordTask("s-12");
    commitLog(logWith(entry("s-12")));
    const failing = vi.spyOn(decisions, "requestDecisionAgain").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await dispatch(id);
    failing.mockRestore();
    expect(get(id).status).toBe("queued");
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).find((item) => item.title === "Record tasks held: the change log check failed")?.detail).toContain(id);
    expect(listSessionsForProject(PROJECT).some((session) => session.dispatchedTaskIds?.includes(id))).toBe(false);
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("says why nothing started when a person had said not to run it", async () => {
    const id = recordTask("s-12");
    commitLog(logWith(entry("s-12")));
    await dispatchApprovedTasks([id], deps);
    await answerDecision({ itemId: question(id)!.id, user: ADMIN, optionId: "reject" });
    expect(await dispatchApprovedTasks([id], deps)).toMatchObject({ status: "waiting", reason: expect.stringContaining("already has its line") });
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("asks again about a task put back in the queue after a no, and runs it on the later yes", async () => {
    const id = recordTask("s-12");
    commitLog(logWith(entry("s-12")));
    await dispatchApprovedTasks([id], deps);
    await answerDecision({ itemId: question(id)!.id, user: ADMIN, optionId: "reject" });
    // While it stands declined, the answer stands too.
    await dispatchApprovedTasks([id], deps);
    expect(findDecisionByKey(PROJECT, `recorded_change:${id}:1`)).toBeUndefined();
    patchImprovementTask(id, { dispatchState: undefined });
    await dispatchApprovedTasks([id], deps);
    const second = findDecisionByKey(PROJECT, `recorded_change:${id}:1`)!;
    expect(second.status).toBe("open");
    expect(get(id).dispatchState).toBe("blocked");
    answerDecisionItem(second.id, { optionId: "approve", answeredByUserId: ADMIN.id, answeredAt: new Date().toISOString() });
    git("branch", "main");
    giveToProjectUser();
    expect(await dispatchApprovedTasks([id], deps)).toMatchObject({ status: "dispatched", taskIds: [id] });
    expect(findDecisionByKey(PROJECT, `recorded_change:${id}:2`)).toBeUndefined();
  });

  it("withdraws the unanswered questions about a task it closes", () => {
    const id = recordTask("s-12");
    const other = recordTask("s-13");
    const ask = (key: string, taskIds: string[]) =>
      requestDecision({
        projectId: PROJECT,
        dedupeKey: key,
        title: "Start?",
        question: "Start?",
        context: "c",
        options: [{ id: "approve", label: "Yes", description: "d" }],
        ruleId: "task_dispatch",
        action: { type: "dispatch_tasks", taskIds }
      }).item.id;
    const only = ask("one", [id]);
    const shared = ask("two", [id, other]);
    commitLog(logWith(entry("s-12")));
    closeRecordedSecurityTasks(PROJECT, "real");
    expect(get(id).status).toBe("rejected");
    expect(getAttentionItem(only)?.status).toBe("dismissed");
    expect(getAttentionItem(shared)?.status).toBe("open");
  });

  it("starts the other tasks of an approved dispatch", async () => {
    const logged = recordTask("s-12");
    const other = recordTask("s-13");
    commitLog(logWith(entry("s-12")));
    // Planning with real git reads the default branch.
    git("branch", "main");
    giveToProjectUser();
    expect(await dispatchApprovedTasks([logged, other], deps)).toMatchObject({ status: "dispatched", taskIds: [other] });
    expect(get(logged).dispatchSessionId).toBeUndefined();
  });

  it.each([
    ["carries a note or a flag of the owners' review", (id: string) => void patchImprovementTask(id, { ownerNotes: ["Owners' review: raised from 50 to 60."] })],
    ["was allowed over budget", (id: string) => void patchImprovementTask(id, { spendApprovedAt: new Date().toISOString() })],
    [
      "was carried by a session before",
      (id: string) => void patchSession(executingSession().id, { dispatchedTaskIds: [id] })
    ],
    [
      "was named in a question a person answered",
      (id: string) => {
        const { item } = requestDecision({
          projectId: PROJECT,
          dedupeKey: `dispatch:${id}`,
          title: "Start?",
          question: "Start?",
          context: "c",
          options: [{ id: "approve", label: "Yes", description: "d" }],
          ruleId: "task_dispatch",
          action: { type: "dispatch_tasks", taskIds: [id] }
        });
        answerDecisionItem(item.id, { optionId: "approve", answeredByUserId: ADMIN.id, answeredAt: new Date().toISOString() });
      }
    ]
  ])("asks, and does not close, when the task %s", (_name, touch) => {
    const id = recordTask("s-12");
    touch(id);
    commitLog(logWith(entry("s-12")));
    closeRecordedSecurityTasks(PROJECT, "real");
    expect(get(id).status).toBe("queued");
    expect(question(id)?.status).toBe("open");
    expect(events(id)).toEqual([]);
  });

  it("finds the line through the finished-work path too: accepted work whose line is committed gets no task", async () => {
    security();
    const session = executingSession();
    commitLog(logWith(entry(session.id)));
    const result = await evaluateFinishedSession(session.id, {
      runner: fakeRunner().runner,
      hasScript: () => true,
      gitMode: "real",
      owner: {
        change: async () => ({ files: ["Dockerfile"], diffs: { Dockerfile: "+RUN echo hi" }, judged: JUDGED }),
        oneShot: async () => ({ ok: true as const, text: JSON.stringify({ decision: "approve", summary: "Fine." }), costUsd: 0 }),
        repoRoot: "/nonexistent"
      }
    });
    expect(result.action).toBe("accepted");
    expect(newRecordTasks(session.id)).toEqual([]);
  });
});
