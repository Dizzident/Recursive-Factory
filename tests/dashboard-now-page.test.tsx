/**
 * The Dashboard's "What the app is doing now" panel and the Running Sessions card, read from stored records: today's
 * state (work being added, no session running, 89 tasks held), access by project, an unreadable switch, a failed read,
 * owners reviewing, checks running, plans being written, and sessions and tasks in each state.
 *
 * The seeded users: admin and power belong to p-recursive-core and p-security-audit, dev to p-recursive-core only.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
const live = new Set<string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/components/auto-refresh", () => ({
  AutoRefresh: ({ intervalMs, onlyWhenVisible }: { intervalMs?: number; onlyWhenVisible?: boolean }) => <i data-auto-refresh={intervalMs} data-only-visible={String(Boolean(onlyWhenVisible))} />
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/claude/runtime-session-service", async (original) => ({
  ...(await original<typeof import("@/lib/claude/runtime-session-service")>()),
  hasLiveRuntimeForAppSession: (id: string) => live.has(id)
}));

import DashboardPage from "@/app/(workspace)/dashboard/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { noteCheckRunning } from "@/lib/check-activity";
import { getDb } from "@/lib/db/connection";
import { holdNewTasks, pauseDispatch } from "@/lib/dispatch/pause";
import * as mockDb from "@/lib/mock-db";
import {
  createDecisionItem,
  createImprovementTaskFromPlaybook,
  createPlaybookProposal,
  createInvestigation,
  createPlaybookRun,
  createProject,
  createSession,
  newTaskHoldKey,
  patchImprovementTask,
  patchSession,
  recordAgentTurn,
  setSessionPlan,
  transitionSessionStatus,
  updatePlaybookRun,
  writeMetadataValue
} from "@/lib/mock-db";
import { planningSlotsHeld, releasePlanning, reservePlanning } from "@/lib/parallel/capacity";
import type { IntegrationState, ProposalGrade } from "@/lib/types";
import { makePlaybook } from "./playbooks-helpers";

const CORE = "p-recursive-core";
const AUDIT = "p-security-audit";

beforeEach(() => {
  cookieStore.clear();
  live.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  getDb().prepare("DELETE FROM records WHERE type IN ('session', 'improvement_task', 'attention_item', 'playbook_run', 'investigation')").run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function signIn(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function tasks(count: number, projectId = CORE) {
  return Array.from({ length: count }, (_, index) => createImprovementTaskFromPlaybook({ projectId, title: `Task ${index}`, detail: "d", recommendation: "r" }));
}

function session(projectId = CORE, prompt = "Fix the question text\nMore detail") {
  return createSession({ projectId, userId: "u-power", initialPrompt: prompt });
}

/** A session whose agent has finished, as one whose work is being added is. */
function completed(projectId = CORE, prompt?: string) {
  const created = session(projectId, prompt);
  setSessionPlan(created.id, "Plan");
  transitionSessionStatus(created.id, "executing");
  transitionSessionStatus(created.id, "completed");
  return created.id;
}

function integrating(status: IntegrationState["status"], projectId = CORE, startedMinutesAgo = 12, prompt?: string, extra: Partial<IntegrationState> = {}) {
  const id = completed(projectId, prompt);
  const at = minutesAgo(startedMinutesAgo);
  patchSession(id, { integrationState: { status, attempts: 0, queuedAt: at, updatedAt: at, ...extra } });
  return id;
}

function executing(turn?: "working" | "idle", projectId = CORE) {
  const created = session(projectId);
  setSessionPlan(created.id, "Plan");
  transitionSessionStatus(created.id, "executing");
  if (turn) recordAgentTurn(created.id, turn === "idle" ? { state: "idle", finished: true } : { state: "working" });
  return created.id;
}

/** Plain text of the page, tags removed, so a sentence split over elements still reads as one. */
async function page() {
  const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({}) }));
  const text = html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const panel = html.match(/<div class="rf-panel rf-clip p-6" id="now">([\s\S]*?)<\/div><div class="grid/)?.[1] ?? "";
  const panelText = panel.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const card = html.match(/Running Sessions<\/h2><p[^>]*>(\d+)<\/p>(?:<p class="[^"]*">([^<]*)<\/p>)?<\/article>/);
  expect(card, "the Running Sessions card").not.toBeNull();
  return { html, text, panel: panelText, count: card![1], line: card![2] };
}

describe("today's state: work being added, no session running, 89 tasks held", () => {
  beforeEach(async () => {
    await signIn("power");
    integrating("merging", CORE, 12);
    tasks(89);
    holdNewTasks(CORE, "Rework of the workflow first.", "u-admin", new Date(Date.now() - 3 * 3_600_000));
  });

  it("says what is happening and why the tasks wait", async () => {
    const { panel } = await page();
    expect(panel).toMatch(/^What the app is doing now Recursive Core Adding finished work to the shared version since (\d+ \w+ \d+, )?\d\d:\d\d UTC \(12 minutes\): "Fix the question text" \(s-\S+\)\./);
    expect(panel).toMatch(/New tasks are on hold since (\d+ \w+ \d+, )?\d\d:\d\d UTC \(3 hours\)\. 89 tasks wait\. None of them starts until the hold ends\. Reason recorded: “Rework of the workflow first\.”/);
    expect((await page()).html).toContain(`href="/projects/${CORE}/autonomy#hold-tasks"`);
    expect(panel).not.toContain("rf/integration");
  });

  it("does not say the three things the owner saw, nor that all is well", async () => {
    const { text, count, line } = await page();
    expect(text).not.toContain("89 tasks queued");
    expect(text).not.toContain("No active sessions.");
    expect(text).not.toContain("nominal");
    expect(text).not.toContain("Nothing is running and nothing is waiting.");
    // The card's 000 is true, but no longer stands alone: the work being added and the held tasks are under it.
    expect(count).toBe("000");
    expect(line).toBe("1 finished piece of work being added to the shared version · 89 tasks on hold");
    expect(text).toContain("No session is running right now. What else is happening is listed under “What the app is doing now” above.");
  });

  it("refreshes by itself, as holds and time limits change no watched record, but not while the tab is hidden", async () => {
    expect((await page()).html).toContain('data-auto-refresh="60000" data-only-visible="true"');
  });
});

describe("when nothing happens", () => {
  it("says so plainly, and does not point to the panel", async () => {
    await signIn("power");
    const { panel, text, line } = await page();
    expect(panel).toBe("What the app is doing now Nothing is running and nothing is waiting.");
    expect(text).toContain("No session is running right now.");
    expect(text).not.toContain("What else is happening");
    expect(line).toBeUndefined();
  });

  it("keeps a task that may start as queued, and gives it a line with what the last pass recorded (point 1)", async () => {
    await signIn("power");
    const [first, second] = tasks(2);
    writeMetadataValue(
      `dispatch_waiting:${CORE}`,
      JSON.stringify([
        { taskIds: [first!.id], title: "Task 0", areas: ["app/login"], reason: "Its areas overlap with s-40." },
        { taskIds: ["it-gone"], title: "Old batch", areas: [], reason: "A batch that is no longer queued." }
      ])
    );
    void second;
    const { line, panel } = await page();
    expect(line).toBe("2 tasks queued");
    expect(panel).toBe('What the app is doing now Recursive Core 2 tasks are queued and not on hold. Reason recorded for "Task 0": “Its areas overlap with s-40.”');
  });

  it("never says nothing is waiting to a member who may not see the tasks", async () => {
    tasks(2);
    await signIn("dev");
    const { panel, line } = await page();
    expect(panel).toBe("What the app is doing now Tasks are queued and not on hold.");
    expect(line).toBeUndefined();
  });
});

describe("access by project", () => {
  it("shows nothing of a project the viewer does not belong to, administrators included", async () => {
    const secret = createProject({ name: "Secret", description: "d", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    integrating("merging", secret, 5, "Secret task title");
    holdNewTasks(secret, "secret reason", "u-nobody");
    executing(undefined, secret);
    for (const account of ["admin", "power", "dev"] as const) {
      await signIn(account);
      const { panel } = await page();
      expect(panel).not.toContain("Secret");
      expect(panel).not.toContain("secret reason");
      expect(panel).toBe("What the app is doing now Nothing is running and nothing is waiting.");
    }
  });

  it("shows a member only the projects they belong to, with names when there are several", async () => {
    integrating("merging", AUDIT, 5, "Audit work");
    await signIn("dev");
    expect((await page()).panel).toBe("What the app is doing now Nothing is running and nothing is waiting.");
    await signIn("power");
    const { panel } = await page();
    expect(panel).toContain("Security Audit Workspace Adding finished work");
    expect(panel).not.toContain("Recursive Core");
  });

  it("counts held tasks only for a viewer who may see the pipeline", async () => {
    tasks(3);
    holdNewTasks(CORE, "r", "u-admin");
    await signIn("dev");
    const dev = await page();
    expect(dev.panel).toContain("New tasks are on hold since");
    expect(dev.panel).toContain("No task starts until the hold ends.");
    expect(dev.panel).not.toContain("3 tasks");
    expect(dev.line).toBeUndefined();
    await signIn("power");
    expect((await page()).panel).toContain("3 tasks wait. None of them starts until the hold ends.");
  });

  it("counts on the card the held tasks of a project an administrator does not belong to, in the pipeline's scope", async () => {
    const secret = createProject({ name: "Secret", description: "d", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    tasks(2, secret);
    holdNewTasks(secret, "r", "u-nobody");
    tasks(1);
    await signIn("admin");
    const { line, panel } = await page();
    expect(line).toBe("2 tasks on hold · 1 task queued");
    expect(panel).not.toContain("Secret");
  });
});

describe("switches", () => {
  beforeEach(() => signIn("power"));

  it("counts an unreadable hold as on, on the panel and on the card", async () => {
    tasks(4);
    writeMetadataValue(newTaskHoldKey(CORE), "{not json");
    const { panel, line } = await page();
    expect(panel).toContain("New tasks are on hold: the setting could not be read, so the app treats it as on. 4 tasks wait. None of them starts until the hold ends.");
    expect(line).toBe("4 tasks on hold");
  });

  it("counts tasks under a pause as on hold, and says what the pause stops", async () => {
    tasks(2);
    pauseDispatch(CORE, "Cleanup", "u-admin");
    const { panel, line } = await page();
    expect(panel).toContain("New work is paused since");
    expect(panel).toContain("Reason recorded: “Cleanup”");
    expect((await page()).html).toContain(`href="/projects/${CORE}/autonomy#pause"`);
    expect(line).toBe("2 tasks on hold");
  });

  it("counts a task with a later date of its own as on hold, and names the date", async () => {
    const [dated, free] = tasks(2);
    patchImprovementTask(dated!.id, { holdUntil: "2099-01-02T03:04:00.000Z", holdReason: "failure" });
    void free;
    const { panel, line } = await page();
    expect(panel).toContain("1 task has a later start date; the earliest is 2 Jan 2099, 03:04 UTC.");
    expect(line).toBe("1 task on hold · 1 task queued");
  });

  it("counts a declined and a blocked task as on hold, with their reasons", async () => {
    const [declined, blocked] = tasks(2);
    patchImprovementTask(declined!.id, { dispatchState: "declined" });
    patchImprovementTask(blocked!.id, { dispatchState: "blocked" });
    const { panel, line } = await page();
    expect(panel).toContain("1 task was turned down and does not start.");
    expect(panel).toContain("1 task waits for a person's answer before it starts.");
    expect(line).toBe("2 tasks on hold");
  });
});

describe("a failed read", () => {
  it("says which project could not be read, shows the others, and never says that nothing happens", async () => {
    await signIn("power");
    integrating("merging", CORE, 3);
    const real = mockDb.listSessionsInIntegration;
    vi.spyOn(mockDb, "listSessionsInIntegration").mockImplementation((projectId, statuses) => {
      if (projectId === AUDIT) throw new Error("disk I/O error");
      return real(projectId, statuses);
    });
    const { panel } = await page();
    expect(panel).toContain("Recursive Core Adding finished work");
    expect(panel).toContain("Security Audit Workspace The app could not read what is happening in this project.");
    expect(panel).not.toContain("Nothing is running");
  });
});

describe("what runs", () => {
  beforeEach(() => signIn("power"));

  it("tells working sessions, interrupted ones and ones between turns apart", async () => {
    live.add(executing());
    live.add(executing("working"));
    const stopped = executing("working");
    const idle = executing("idle");
    const { panel } = await page();
    expect(panel).toContain("Work is running in 2 sessions.");
    expect(panel).toContain(`${stopped} stopped in the middle of its work and has not continued yet.`);
    expect(panel).toContain(`The agent in ${idle} is not working right now.`);
  });

  it("names an owner reviewing a merge on its line, and owners reviewing plans and finished work", async () => {
    const merging = integrating("merging", CORE, 10);
    const architect = makePlaybook({ name: "Architect" });
    const security = makePlaybook({ name: "Security Owner" });
    const quality = makePlaybook({ name: "Quality Manager" });
    const start = (playbookId: string, owner: NonNullable<Parameters<typeof createPlaybookRun>[0]["owner"]>) => {
      const run = createPlaybookRun({ playbookId, trigger: "event", owner })!;
      updatePlaybookRun(run.id, { status: "running", startedAt: minutesAgo(2) });
    };
    start(architect.id, { kind: "review", sessionId: merging, asker: { type: "system" } });
    start(security.id, { kind: "plan_review", sessionId: "s-plan", asker: { type: "system" } });
    const other = session().id;
    start(quality.id, { kind: "review", sessionId: other, asker: { type: "system" } });
    const { panel } = await page();
    expect(panel).toMatch(/Adding finished work to the shared version since [^:]+:\d\d UTC \(10 minutes\): "Fix the question text" \(s-\S+\)\. The Architect is checking that the work fits with the rest\./);
    expect(panel).toContain("The Security Owner is reviewing the plan of s-plan since");
    expect(panel).toContain(`The Quality Manager is checking the finished work of ${other} since`);
    expect(panel.match(/Architect/g)).toHaveLength(1);
  });

  it("says a merge with nothing recorded for 90 minutes has taken unusually long, and counts an owner run since as progress", async () => {
    const stuck = integrating("merging", CORE, 120);
    expect((await page()).panel).toContain(`Adding finished work to the shared version has taken unusually long: "Fix the question text" (${stuck}).`);
    const owner = makePlaybook({ name: "Architect" });
    const run = createPlaybookRun({ playbookId: owner.id, trigger: "event", owner: { kind: "review", sessionId: stuck, asker: { type: "system" } } })!;
    updatePlaybookRun(run.id, { status: "completed", startedAt: minutesAgo(30), finishedAt: minutesAgo(20) });
    const { panel } = await page();
    expect(panel).toContain(`"Fix the question text" (${stuck}).`);
    expect(panel).toContain("Adding finished work to the shared version since");
    expect(panel).not.toContain("unusually long");
  });

  it("lists accepted work waiting its turn, work waiting for a person, and work kept out (point 4)", async () => {
    integrating("merging", CORE, 2);
    integrating("queued", CORE, 1);
    integrating("awaiting_review", CORE, 30);
    integrating("escalated", CORE, 30);
    integrating("escalated", CORE, 30, undefined, { reacceptanceRequired: true, personMustAccept: true });
    // Escalated while the session still runs: it is being worked on, not waiting for a person.
    const running = executing("working");
    live.add(running);
    patchSession(running, { integrationState: { status: "escalated", attempts: 0, queuedAt: minutesAgo(5), updatedAt: minutesAgo(5) } });
    const { panel } = await page();
    expect(panel).toContain("1 more piece of accepted work waits to be added to the shared version, queued since");
    expect(panel).toContain("2 pieces of accepted work wait for a person before they are added to the shared version.");
    expect(panel).toContain("1 piece of finished work is kept out of the shared version until a person accepts it as finished again.");
  });

  it("counts plans being written, plans waiting to be written and approved plans waiting to start", async () => {
    const refining = (state: "queued" | "running") => {
      const created = session();
      patchSession(created.id, { planJob: { id: `j-${created.id}`, state, requesterId: "u-power", refinement: "", queuedAt: minutesAgo(1), updatedAt: minutesAgo(1) } });
    };
    refining("running");
    refining("queued");
    const approved = session();
    setSessionPlan(approved.id, "Plan");
    patchSession(approved.id, { autoStart: true, waitReason: "This project is already running 2 of 2 sessions at once." });
    const { panel } = await page();
    expect(panel).toMatch(/The plan of s-\S+ is being written or revised: "Fix the question text"\./);
    expect(panel).toContain("1 plan waits for its turn to be written.");
    expect(panel).toContain("1 approved plan waits to start. Reason recorded: “This project is already running 2 of 2 sessions at once.”");
  });

  it("links approved plans someone starts in Sessions and sessions in planning, as the card counts them (point 2)", async () => {
    const approved = session();
    setSessionPlan(approved.id, "Plan");
    session();
    const { panel, html, line } = await page();
    expect(line).toBe("1 plan to approve in Sessions");
    expect(panel).toContain("1 approved plan waits for someone to start it in Sessions.");
    expect(panel).toContain("1 session is in planning: nobody has approved its plan yet.");
    expect(html).toContain(`href="/projects/${CORE}/sessions?status=approved"`);
    expect(html).toContain(`href="/projects/${CORE}/sessions?status=refining"`);
  });

  it("counts running investigations and links the open questions", async () => {
    createInvestigation({ projectId: CORE, userId: "u-power", query: "Why?", scope: "parent_repo" });
    createDecisionItem({
      projectId: CORE,
      title: "Accept the finished work?",
      detail: "d",
      severity: "warning",
      decision: { question: "Go on?", options: [{ id: "approve", label: "Approve", description: "Go." }], ruleId: "plan_approval", dedupeKey: "k-1", batchId: "b", action: { type: "close_task", taskId: "it-1", fixedByTaskId: "it-2" } }
    });
    const { panel, html } = await page();
    expect(panel).toContain("1 investigation is running.");
    expect(panel).toContain('1 question waits for an answer in "Needs your decision" below. Question: “Accept the finished work?”');
    expect(html).toContain('href="#decisions"');
  });
});

describe("checks running now, kept in memory (point 3)", () => {
  beforeEach(() => signIn("power"));

  it("names a merge's check on its line and a turn's check on its own, and nothing once they end", async () => {
    const merging = integrating("merging", CORE, 20);
    const turn = executing("idle");
    const doneMerge = noteCheckRunning({ projectId: CORE, sessionId: merging, check: "tests", of: "merge" }, new Date(Date.now() - 12 * 60_000));
    const doneTurn = noteCheckRunning({ projectId: CORE, sessionId: turn, check: "typecheck", of: "turn" }, new Date(Date.now() - 3 * 60_000));
    try {
      const { panel } = await page();
      expect(panel).toMatch(new RegExp(`\\(${merging}\\)\\. The tests are running since \\d\\d:\\d\\d UTC \\(12 minutes\\)\\.`));
      expect(panel).toMatch(new RegExp(`The app is running the type check on the work of ${turn} since \\d\\d:\\d\\d UTC \\(3 minutes\\)\\.`));
    } finally {
      doneMerge();
      doneTurn();
    }
    const { panel } = await page();
    expect(panel).not.toContain("running the");
    expect(panel).not.toContain("are running since");
  });

  it("does not list a check of another project", async () => {
    const other = noteCheckRunning({ projectId: "p-other", sessionId: "s-x", check: "lint", of: "turn" });
    try {
      expect((await page()).panel).toBe("What the app is doing now Nothing is running and nothing is waiting.");
    } finally {
      other();
    }
  });
});

describe("plans being written outside the dispatcher's lock (point 5)", () => {
  beforeEach(() => signIn("power"));

  type Entry = { projectId: string; taskIds: string[]; title: string; areas: string[]; sessionCreated: boolean; done: Promise<unknown> };
  const batches = () => (globalThis as typeof globalThis & { __rfBatchesBeingPlanned?: Set<Entry> }).__rfBatchesBeingPlanned!;

  it("shows a batch before and after its session exists, and not while the owners review its plan", async () => {
    // The dispatcher module creates the set when it loads; the page imports it.
    await page();
    const [task] = tasks(1);
    patchImprovementTask(task!.id, { dispatchState: "planning" });
    const entry: Entry = { projectId: CORE, taskIds: [task!.id], title: "Fix the login page", areas: [], sessionCreated: false, done: Promise.resolve() };
    batches().add(entry);
    try {
      let view = await page();
      expect(view.panel).toContain('A plan is being written: "Fix the login page".');
      // Being planned is not "on hold": the card counts it as queued.
      expect(view.line).toBe("1 task queued");
      expect(view.panel).toContain("1 task is marked as taken up by a plan or a session.");

      const created = session(CORE, "Fix the login page");
      entry.sessionCreated = true;
      patchImprovementTask(task!.id, { dispatchState: undefined, dispatchSessionId: created.id });
      view = await page();
      expect(view.panel).toContain(`The plan of ${created.id} is being written or revised: "Fix the login page".`);

      const owner = makePlaybook({ name: "Architect" });
      const run = createPlaybookRun({ playbookId: owner.id, trigger: "event", owner: { kind: "plan_review", sessionId: created.id, asker: { type: "system" } } })!;
      updatePlaybookRun(run.id, { status: "running", startedAt: minutesAgo(1) });
      view = await page();
      expect(view.panel).toContain(`The Architect is reviewing the plan of ${created.id} since`);
      expect(view.panel).not.toContain("is being written or revised");
    } finally {
      batches().delete(entry);
    }
  });

  it("counts a planning slot held inside the lock without a title", async () => {
    reservePlanning(CORE);
    try {
      expect(planningSlotsHeld(CORE)).toBe(1);
      expect((await page()).panel).toBe("What the app is doing now Recursive Core A plan is being written.");
    } finally {
      releasePlanning(CORE);
    }
  });
});

describe("tasks that cannot start for a reason of their own (point 8)", () => {
  beforeEach(() => signIn("power"));

  it("with the hold on, does not count tasks being planned as held, and says 'of them also' for the rest", async () => {
    const [planning, dated, declined] = tasks(4);
    patchImprovementTask(planning!.id, { dispatchState: "planning" });
    patchImprovementTask(dated!.id, { holdUntil: "2099-01-02T03:04:00.000Z", holdReason: "failure" });
    patchImprovementTask(declined!.id, { dispatchState: "declined" });
    holdNewTasks(CORE, "r", "u-admin");
    const { panel, line } = await page();
    expect(panel).toContain("3 tasks wait. None of them starts until the hold ends.");
    expect(panel).toContain("1 of them also has a later start date; the earliest is 2 Jan 2099, 03:04 UTC.");
    expect(panel).toContain("1 of them was also turned down.");
    expect(panel).toContain("1 task is marked as taken up by a plan or a session.");
    expect(line).toBe("3 tasks on hold · 1 task queued");
  });

  it("gives a task that looks done and a proposed playbook change lines of their own, and counts neither as queued", async () => {
    const [looksDone, other] = tasks(2);
    patchImprovementTask(looksDone!.id, { suspectedFixedByTaskId: other!.id });
    patchImprovementTask(other!.id, { dispatchState: "blocked" });
    const playbook = makePlaybook({ name: "Watcher", projectId: CORE });
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    createPlaybookProposal({
      playbookId: playbook.id,
      sourceRunId: run.id,
      change: { instructions: "New." } as never,
      rationale: "r",
      grade: { overall: 4, priority: 70, scores: {}, justification: "ok" } as unknown as ProposalGrade,
      description: "d",
      proposedChange: "c"
    });
    const { panel, line } = await page();
    expect(panel).toContain("1 task looks already done and waits for a person's answer.");
    expect(panel).toContain("1 proposed change to the regular checks is queued. It is handled apart from other tasks.");
    expect(panel).toContain("1 task waits for a person's answer before it starts.");
    expect(panel).not.toContain("queued and not on hold");
    expect(line).toBe("3 tasks on hold");
  });
});

describe("the card judges a merge as the panel does (point 6)", () => {
  it("does not say work is being added when nothing was recorded for it for too long", async () => {
    await signIn("power");
    integrating("merging", CORE, 120);
    const { line, panel } = await page();
    expect(line).toBe("1 addition to the shared version has taken unusually long");
    expect(panel).toContain("has taken unusually long");
  });
});

describe("the shared read of runs", () => {
  it("marks every project unreadable when it fails, and never says that nothing happens", async () => {
    await signIn("power");
    vi.spyOn(mockDb, "listPlaybookRunsActiveOrSince").mockImplementation(() => {
      throw new Error("disk I/O error");
    });
    const { panel } = await page();
    expect(panel).toContain("Recursive Core The app could not read what is happening in this project.");
    expect(panel).toContain("Security Audit Workspace The app could not read what is happening in this project.");
    expect(panel).not.toContain("Nothing is running");
  });

  it("reads the runs of all the viewer's projects at once", async () => {
    await signIn("power");
    const spy = vi.spyOn(mockDb, "listPlaybookRunsActiveOrSince");
    await page();
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...spy.mock.calls[0]![0]].sort()).toEqual([CORE, AUDIT].sort());
  });
});
