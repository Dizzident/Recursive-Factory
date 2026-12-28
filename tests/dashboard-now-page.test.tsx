/**
 * The Dashboard's "What the app is doing now" panel and the Running Sessions card, read from stored records: today's
 * state (work being added, no session running, 89 tasks held), access by project, an unreadable switch, a failed read,
 * owners reviewing, checks running, plans being written, and sessions and tasks in each state.
 *
 * The seeded users: admin and power belong to p-recursive-core and p-security-audit, dev to p-recursive-core only.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { inspectFailure, NOTHING_NEW_REASON, NOTHING_TAKES_IT_OUT_REASON } from "@/lib/auto-update/main-move";
import type { MainMoveRecord } from "@/lib/auto-update/main-move";
import { applyPolicyChange } from "@/lib/autonomy/policy-store";
import { requestDecision } from "@/lib/autonomy/decisions";
import { loginWithInternalOAuth } from "@/lib/auth";
import { describeNow } from "@/lib/dashboard/now";
import { readNow } from "@/lib/dashboard/now-facts";
import { UPDATER_OUTCOMES } from "@/lib/host-updater/status";
import type { UpdaterOutcome } from "@/lib/host-updater/status";
import { holdReason, refusedCarryDetail } from "@/lib/must-ask/hold-reasons";
import type { RefusedCommit } from "@/lib/must-ask/held-noes";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { makeTempDir } from "./temp";
import { noteCheckRunning } from "@/lib/check-activity";
import { enqueueBackgroundJob } from "@/lib/claude/background-jobs";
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
  answerDecisionItem,
  createAttentionItem,
  createSession,
  getInterventionPolicy,
  mainDoorRevertsKey,
  mainDoorUnfinishedKey,
  mainMoveKey,
  newTaskHoldKey,
  listImprovementTasks,
  patchImprovementTask,
  patchSession,
  recordAgentTurn,
  refusedCommitsKey,
  setSessionPlan,
  transitionSessionStatus,
  updatePlaybookRun,
  updateSessionReflectionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { LIST_SPECS } from "@/lib/list-query";
import { planningSlotsHeld, releasePlanning, releaseSlot, reservePlanning, reserveSlot } from "@/lib/parallel/capacity";
import { RUN_STATUS_LABELS } from "@/lib/playbooks/view";
import { INTEGRATION_STATUS_LABELS, SESSION_STATUS_LABELS } from "@/lib/session-status";
import type { ImprovementTask, IntegrationState, PlaybookRunStatus, ProposalGrade, Session } from "@/lib/types";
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
  vi.unstubAllEnvs();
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

const COMMIT = "a".repeat(40);
/** The updater's time format: whole seconds, UTC. */
const updaterTime = (minutes: number) => minutesAgo(minutes).replace(/\.\d{3}Z$/, "Z");

/** The updater's folder, private to this test. */
function updaterDir() {
  const dir = makeTempDir("now-updater-");
  vi.stubEnv("RF_UPDATER_STATUS_DIR", dir);
  return dir;
}

function updaterReport(outcome: UpdaterOutcome, minutes = 1) {
  writeFileSync(join(updaterDir(), "status.json"), JSON.stringify({ time: updaterTime(minutes), outcome, candidate: COMMIT, deployed: COMMIT, schemaChanged: false, savedCopies: 0, savedCopiesMb: 0 }));
}

function quiesce(untilMinutes: number) {
  writeFileSync(join(updaterDir(), "quiesce.json"), JSON.stringify({ since: updaterTime(1), until: new Date(Date.now() + untilMinutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z") }));
}

/**
 * An undo filed for a no to a session's work, as `undoForNo` (lib/must-ask/main-door.ts) leaves it, not done yet. `by`: who
 * said no (u-power is a person; null: not known to be a person). `refusal`: more of the refusal record.
 */
function undoFiled(sessionId: string, filedMinutesAgo = 90, by: string | null = "u-power", refusal: Partial<RefusedCommit> = {}) {
  writeMetadataValue(refusedCommitsKey(CORE), JSON.stringify([{ sessionId, commit: COMMIT, at: minutesAgo(filedMinutesAgo + 5), ...(by ? { by } : {}), decisionId: "d-1", undoFiled: { step: COMMIT, at: minutesAgo(filedMinutesAgo) }, ...refusal }]));
  writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify([{ decisionId: "d-1", files: [], culprits: [COMMIT], what: ["A change you said no to."], tries: 0, noOf: { sessionId, commit: COMMIT } }]));
}

/** The question about a refused change (`askRefusedUndo`), stored on the undo request (`asked`); "back": "May the rest go live?". */
function refusedUndoAsked(sessionId: string, back = false): string {
  const item = createDecisionItem({
    projectId: CORE,
    title: "A change you said no to cannot be taken out alone",
    detail: "Take that work out too?",
    severity: "warning",
    decision: {
      question: "Take that work out too?",
      options: [{ id: "take_out", label: "Take that work out too", description: "d" }, { id: "stays_out", label: "Yes, the change stays out", description: "d" }, { id: "later", label: "Not now", description: "d" }],
      ruleId: "owner_review",
      dedupeKey: `refused-undo:${sessionId}`,
      batchId: "b-3",
      action: { type: "record_only", topic: "refused_undo", sessionId, commit: COMMIT, steps: [], ...(back ? { back: COMMIT } : {}) }
    }
  });
  const requests = JSON.parse(mockDb.readMetadataValue(mainDoorRevertsKey(CORE))!) as Array<Record<string, unknown>>;
  writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, asked: { decisionId: item.id, steps: [], tip: COMMIT } }))));
  return item.id;
}

/** A part of an answer to the day's question still to be carried out, which still stands (`stillStands`, lib/must-ask/main-door.ts). */
function unfinishedAnswer(sessionId: string, choice: "allow" | "send_back") {
  const item = createDecisionItem({
    projectId: CORE,
    title: "Finished work waits before going live",
    detail: "May it go live?",
    severity: "warning",
    decision: {
      question: "May it go live?",
      options: [{ id: "allow", label: "Allow", description: "d" }, { id: "undo-0", label: "Undo 1", description: "d" }],
      ruleId: "owner_review",
      dedupeKey: `main-door:${sessionId}`,
      batchId: "b-2",
      action: { type: "record_only", topic: "main_door", main: COMMIT, tip: COMMIT, files: [], culprits: [], groups: [{ files: [], culprits: [], fingerprints: [], held: { sessionId, tree: "t-1", commit: COMMIT } }] }
    }
  });
  answerDecisionItem(item.id, { optionId: choice === "allow" ? "allow" : "undo-0", answeredByUserId: "u-power", answeredAt: minutesAgo(5) });
  writeMetadataValue(mainDoorUnfinishedKey(CORE), JSON.stringify([{ decisionId: item.id, group: 0, sessionId, tree: "t-1", commit: COMMIT, choice, tries: 1 }]));
}

/** Kept-out work sent back while it held refused work, done again as a new task (`redoWithout`, lib/must-ask/main-door.ts). */
function redoneWithoutRefused() {
  const [old] = tasks(1);
  const id = integrating("escalated", CORE, 20, undefined, { reacceptanceRequired: true, personNo: { at: minutesAgo(10), commits: [COMMIT], keepOut: true } });
  const redo = createImprovementTaskFromPlaybook({ projectId: CORE, title: "Do again without work that was said no to: Task 0", detail: "d", recommendation: "r", sourceSessionId: "app", triageKept: true, reviewKey: `redo-without:${id}:${COMMIT}` })!;
  patchSession(id, { dispatchedTaskIds: [old!.id] });
  patchImprovementTask(old!.id, { status: "rejected", closedAsFixedByTaskId: redo.id } as never);
  return id;
}

function mainMove(record: MainMoveRecord) {
  applyPolicyChange(CORE, { preset: "autonomous", overrides: {} }, "u-admin");
  writeMetadataValue(mainMoveKey(CORE), JSON.stringify(record));
}

/** Finished work held for the day's question with this reason (`mustAskHeld`, lib/integration.ts). */
function heldForDay(kind: "needs_person" | "not_reviewed" | "unchecked" | "carries_refused", extra: Partial<IntegrationState> = {}, detail = refusedCarryDetail("s-x", COMMIT)) {
  const effect = holdReason(kind, { detail });
  return integrating("awaiting_review", CORE, 30, undefined, { heldTree: "t-1", mustAskHeld: { tree: "t-1", effects: [effect], commit: COMMIT }, heldSince: { first: minutesAgo(60), commit: COMMIT, since: minutesAgo(60) }, ...extra });
}

/** Older than the owners' two days (`OWNERS_WAIT_DAYS`): asked anyway. */
const longHeld = { heldSince: { first: minutesAgo(3 * 24 * 60), commit: COMMIT, since: minutesAgo(3 * 24 * 60) } };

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
    expect(panel).toContain("1 plan waits for your approval in Sessions.");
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

describe("sessions being started (review 2, point 1)", () => {
  beforeEach(() => signIn("power"));

  it("says a plan whose agent is being started is being started, not waiting or being written", async () => {
    const approved = session();
    setSessionPlan(approved.id, "Plan");
    patchSession(approved.id, { dispatchedTaskIds: ["it-x"] });
    reserveSlot(approved.id);
    try {
      const { panel } = await page();
      expect(panel).toContain(`${approved.id} is being started.`);
      expect(panel).not.toContain("not finished yet");
      expect(panel).not.toContain("approval");
    } finally {
      releaseSlot(approved.id);
    }
  });

  it("says a session marked as running with no turn and no process yet is being started, not stopped", async () => {
    const id = executing();
    const { panel } = await page();
    expect(panel).toContain(`${id} is being started.`);
    expect(panel).not.toContain("stopped in the middle");
  });

  it("says starting has taken unusually long once nothing changed for 20 minutes", async () => {
    const id = executing();
    patchSession(id, { updatedAt: minutesAgo(21) } as never);
    const { panel } = await page();
    expect(panel).toContain(`Starting ${id} has taken unusually long: the last sign of it is from`);
  });

  it("leaves a batch whose agent is being started out of the plan line", async () => {
    await page();
    const [task] = tasks(1);
    const created = session(CORE, "Fix the login page");
    setSessionPlan(created.id, "Plan");
    patchImprovementTask(task!.id, { dispatchSessionId: created.id });
    const batches = (globalThis as typeof globalThis & { __rfBatchesBeingPlanned?: Set<unknown> }).__rfBatchesBeingPlanned!;
    const entry = { projectId: CORE, taskIds: [task!.id], title: "Fix the login page", areas: [], sessionCreated: true, done: Promise.resolve() };
    batches.add(entry);
    reserveSlot(created.id);
    try {
      const { panel } = await page();
      expect(panel).toContain(`${created.id} is being started.`);
      expect(panel).not.toContain("being written");
    } finally {
      releaseSlot(created.id);
      batches.delete(entry);
    }
  });
});

describe("looking back at finished sessions (review 2, point 2)", () => {
  beforeEach(() => signIn("power"));

  it("says the app looks back while its job runs, and only that the record is unfinished when no job is there", async () => {
    const running = completed();
    updateSessionReflectionStatus(running, "running");
    let finish = () => {};
    const job = new Promise<void>((resolve) => (finish = resolve));
    expect(enqueueBackgroundJob(`reflection:${running}`, () => job, { projectId: CORE })).toBe(true);
    const stale = completed();
    updateSessionReflectionStatus(stale, "pending");
    try {
      const { panel } = await page();
      expect(panel).toContain(`The app is looking back at ${running} to find improvements.`);
      expect(panel).toContain(`Looking back at ${stale} to find improvements is marked as unfinished, but it is not running or waiting in the app now.`);
      expect(panel).not.toContain(`looking back at ${stale}`);
    } finally {
      finish();
      await job;
    }
  });
});

describe("plans after a restart (review 2, point 5)", () => {
  beforeEach(() => signIn("power"));

  it("says a saved autopilot plan with nothing running for it is not finished yet, and not while its review runs", async () => {
    const saved = session();
    setSessionPlan(saved.id, "Plan");
    patchSession(saved.id, { dispatchedTaskIds: ["it-x"] });
    expect((await page()).panel).toContain(`The plan of ${saved.id} is not finished yet.`);
    const owner = makePlaybook({ name: "Architect" });
    const run = createPlaybookRun({ playbookId: owner.id, trigger: "event", owner: { kind: "plan_review", sessionId: saved.id, asker: { type: "system" } } })!;
    updatePlaybookRun(run.id, { status: "running", startedAt: minutesAgo(1) });
    const { panel } = await page();
    expect(panel).toContain(`The Architect is reviewing the plan of ${saved.id} since`);
    expect(panel).not.toContain("not finished yet");
  });
});

describe("Claude's usage limit (review 2, point 6)", () => {
  it("says when the app tries again, in place of the reasons recorded before", async () => {
    await signIn("power");
    const [task] = tasks(1);
    writeMetadataValue(`dispatch_waiting:${CORE}`, JSON.stringify([{ taskIds: [task!.id], title: "Task 0", areas: [], reason: "Its areas overlap with s-40." }]));
    writeMetadataValue("dispatch_usage_limit_until", new Date(Date.now() + 2 * 3_600_000).toISOString());
    const { panel } = await page();
    expect(panel).toMatch(/Claude's usage limit is reached; the app tries again after (\d+ \w+ \d+, )?\d\d:\d\d UTC\./);
    expect(panel).toContain("1 task is queued and not on hold.");
    expect(panel).not.toContain("overlap");
  });
});

describe("what a member without the pipeline sees", () => {
  it("does not get a batch's title, which is made of task titles", async () => {
    await signIn("power");
    await page();
    const batches = (globalThis as typeof globalThis & { __rfBatchesBeingPlanned?: Set<unknown> }).__rfBatchesBeingPlanned!;
    const entry = { projectId: CORE, taskIds: ["it-x"], title: "Secret task title", areas: [], sessionCreated: false, done: Promise.resolve() };
    batches.add(entry);
    try {
      await signIn("dev");
      const dev = await page();
      expect(dev.panel).toContain("A plan is being written.");
      expect(dev.panel).not.toContain("Secret task title");
      await signIn("power");
      expect((await page()).panel).toContain('A plan is being written: "Secret task title".');
    } finally {
      batches.delete(entry);
    }
  });
});

describe("what the second batch records, read from the stored records", () => {
  beforeEach(() => signIn("power"));

  it("says refused work is being taken out again, from the door's own undo requests, and since when", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    const { panel } = await page();
    expect(panel).toMatch(new RegExp(`Work of ${refused} that a person said no to is being taken out of the shared version again since (\\d+ \\w+ \\d+, )?\\d\\d:\\d\\d UTC \\(1 hour 30 minutes\\)\\.`));
    expect(panel).not.toContain("that was refused is being taken out");
  });

  it("says that no other finished work is added while a no is carried out, and that the app does it by itself unless a notice says otherwise", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    const { panel } = await page();
    expect(panel).toMatch(new RegExp(`Work of ${refused} that a person said no to is being taken out of the shared version again since [^.]*\\. No other finished work is added to the shared version until then\\. The app does this by itself; if something stops it, a notice on this page says so\\.`));
    expect(panel).not.toContain("Nobody has to do anything");
  });

  it("says when the app tries the checks of an undo again, or at its next run where that time cannot be read", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    const requests = JSON.parse(mockDb.readMetadataValue(mainDoorRevertsKey(CORE))!) as Array<Record<string, unknown>>;
    const at = new Date(Date.now() - 10 * 60_000);
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, checkTries: { count: 1, at: at.toISOString() } }))));
    const retry = new Date(at.getTime() + 3_600_000);
    const hhmm = `${String(retry.getUTCHours()).padStart(2, "0")}:${String(retry.getUTCMinutes()).padStart(2, "0")} UTC`;
    let { panel } = await page();
    expect(panel).toContain("but the project's checks did not pass on it or could not be run. The app tries again after");
    expect(panel).toContain(`${hhmm}. No other finished work is added to the shared version until the change is out. The app does this by itself; if something stops it, a notice on this page says so.`);
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, checkTries: { count: 1, at: "not a time" } }))));
    ({ panel } = await page());
    expect(panel).toContain("The app tries again at its next run.");
    // Once the wait is over, the app takes it out again by itself.
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, checkTries: { count: 1, at: minutesAgo(61) } }))));
    ({ panel } = await page());
    expect(panel).not.toContain("tries again");
    expect(panel).toContain("is being taken out of the shared version again since");
  });

  it("says the checks' wait, not \"carries it out at its next run\", where the undo was checked again after the person's answer (the review of 7e3b8320)", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    const id = refusedUndoAsked(refused);
    answerDecisionItem(id, { optionId: "take_out", answeredByUserId: "u-power", answeredAt: minutesAgo(30) });
    const requests = JSON.parse(mockDb.readMetadataValue(mainDoorRevertsKey(CORE))!) as Array<Record<string, unknown>>;
    // A check after the answer could not be run: its wait stands.
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, checkTries: { count: 2, at: minutesAgo(10) } }))));
    let { panel } = await page();
    expect(panel).toContain("but the project's checks did not pass on it or could not be run. The app tries again after");
    expect(panel).not.toContain("carries it out at its next run");
    // A check before the answer: the answer is carried out at the next run.
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, checkTries: { count: 2, at: minutesAgo(40) } }))));
    ({ panel } = await page());
    expect(panel).toContain("the answer is saved, and the app carries it out at its next run");
  });

  it("says a no waits for a person's answer, links to that question, and says a person has to answer it", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    const id = refusedUndoAsked(refused);
    const { panel, html } = await page();
    expect(panel).toContain(`Work of ${refused} that a person said no to waits for a person's answer to the question about it. No other finished work is added to the shared version until then. A person has to answer that question.`);
    expect(panel).not.toContain("is being taken out");
    expect(html).toContain(`href="/dashboard?dec_q=${id}#decision-${id}"`);
    // The question itself carries that anchor.
    expect(html).toContain(`id="decision-${id}"`);
  });

  it("says a person's answer is saved and carried out at the next run, before any wait of its checks; nothing after \"Let the change in after all\"; and \"Not now\" without a day", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    // The narrow undo failed its checks before the person was asked.
    const requests = JSON.parse(mockDb.readMetadataValue(mainDoorRevertsKey(CORE))!) as Array<Record<string, unknown>>;
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify(requests.map((request) => ({ ...request, checkTries: { count: 1, at: minutesAgo(10) } }))));
    for (const [option, back] of [["stays_out", true], ["take_out", false]] as const) {
      const id = refusedUndoAsked(refused, back);
      answerDecisionItem(id, { optionId: option, answeredByUserId: "u-power", answeredAt: minutesAgo(5) });
      const { panel } = await page();
      expect(panel).toContain(`A person answered the question about the work of ${refused} that a person said no to; the answer is saved, and the app carries it out at its next run. No other finished work is added to the shared version until then. The app does this by itself; if something stops it, a notice on this page says so.`);
      expect(panel).not.toContain("is being taken out");
      expect(panel).not.toContain("tries again");
    }
    // Let in: the refusal is gone, its request waits for the next run, which drops it; no line.
    writeMetadataValue(refusedCommitsKey(CORE), "[]");
    expect((await page()).panel).not.toContain(`Work of ${refused}`);
    expect((await page()).panel).not.toContain(`the work of ${refused}`);
    // An account that is not a person's answered: asked again.
    const operator = completed();
    undoFiled(operator, 90);
    answerDecisionItem(refusedUndoAsked(operator), { optionId: "take_out", answeredByUserId: "u-operator", answeredAt: minutesAgo(5) });
    expect((await page()).panel).toContain("the answer to the question about it could not be used (only a person's answer counts), so the app asks a person again at its next run.");
    const later = completed();
    undoFiled(later, 90);
    answerDecisionItem(refusedUndoAsked(later), { optionId: "later", answeredByUserId: "u-power", answeredAt: minutesAgo(60 * 30) });
    const { panel } = await page();
    expect(panel).toContain(`Work of ${later} that a person said no to waits: a person answered "Not now" to the question about it, and the question comes back on a later day. No other finished work is added to the shared version until a person answers it otherwise or the change is out.`);
    expect(panel).not.toContain("tomorrow");
  });

  it("says \"that was refused\", not \"a person said no to\", where the no was not a person's", async () => {
    const kept = completed();
    undoFiled(kept, 90, null);
    const { panel } = await page();
    expect(panel).toContain(`Work of ${kept} that was refused is being taken out of the shared version again since`);
    expect(panel).not.toContain("a person said no to");
  });

  it("says nothing of refused work whose undo stands, nor of an agent's task for it", async () => {
    undoFiled(completed(), 90, "u-power", { undoneBy: "d".repeat(40) });
    createImprovementTaskFromPlaybook({ projectId: CORE, title: "Undo", detail: "d", recommendation: "r", reviewKey: "main-door-undo:d-1:0:1", sourceSessionId: "app" });
    const { panel } = await page();
    expect(panel).not.toContain("taken out");
    expect(panel).not.toContain("take out");
  });

  it("says an undo the app asked for itself as its notice does, and names undos without a session beside a session's", async () => {
    const refused = completed();
    undoFiled(refused, 90);
    const requests = JSON.parse(mockDb.readMetadataValue(mainDoorRevertsKey(CORE))!) as unknown[];
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify([...requests, { decisionId: "kept:1", files: [], culprits: [COMMIT], what: ["x"], tries: 0, only: true }, { decisionId: "d-2", group: 0, files: ["a.ts"], culprits: [COMMIT], what: ["x"], tries: 0 }]));
    const { panel } = await page();
    expect(panel).toContain(`Work of ${refused} that a person said no to is being taken out of the shared version again`);
    expect(panel).toContain("Work that must not go live is being taken out of the shared version again.");
    expect(panel).toContain("A change that was refused is being taken out of the shared version again.");
  });

  it("says there is a task for an agent to take out a change, a person's no only where its refusal says so", async () => {
    createImprovementTaskFromPlaybook({ projectId: CORE, title: "Take out a change the project's owner said no to: x", detail: "d", recommendation: "r", reviewKey: "main-door-undo:d-1:0:1", labels: ["undo"], triageKept: true, sourceSessionId: "app" });
    expect((await page()).panel).toMatch(/There is a task for an agent to take out a change that was refused, since \d\d:\d\d UTC/);
    // Its refusal, found through the undo request of the task's question and group.
    writeMetadataValue(refusedCommitsKey(CORE), JSON.stringify([{ sessionId: "s-x", commit: COMMIT, at: minutesAgo(100), by: "u-power", decisionId: "d-1" }]));
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify([{ decisionId: "d-1", group: 0, files: [], culprits: [COMMIT], what: ["x"], tries: 0, noOf: { sessionId: "s-x", commit: COMMIT } }]));
    expect((await page()).panel).toMatch(/There is a task for an agent to take out a change a person said no to, since \d\d:\d\d UTC/);
    // A no whose work is live already names its session and commit in the task's key; the first task's request is gone.
    writeMetadataValue(mainDoorRevertsKey(CORE), "[]");
    createImprovementTaskFromPlaybook({ projectId: CORE, title: "Take out", detail: "d", recommendation: "r", reviewKey: `main-door-undo:person-no:s-x:${COMMIT}:0:1`, sourceSessionId: "app" });
    expect((await page()).panel).toContain("There are 2 tasks for agents to take out changes that were refused, the first since");
  });

  it("finds an agent's task's refusal by its own group, so a done refusal of another group of the same answer does not hide it", async () => {
    const other = "e".repeat(40);
    const { id: question } = createDecisionItem({
      projectId: CORE,
      title: "Finished work waits before going live",
      detail: "May it go live?",
      severity: "warning",
      decision: {
        question: "May it go live?",
        options: [{ id: "revert", label: "Undo all", description: "d" }],
        ruleId: "owner_review",
        dedupeKey: "main-door:two",
        batchId: "b-3",
        action: {
          type: "record_only",
          topic: "main_door",
          main: COMMIT,
          tip: COMMIT,
          files: [],
          culprits: [],
          groups: [
            { files: [], culprits: [], fingerprints: [], held: { sessionId: "s-a", tree: "t-1", commit: COMMIT } },
            { files: [], culprits: [], fingerprints: [], held: { sessionId: "s-b", tree: "t-2", commit: other } }
          ]
        }
      }
    });
    writeMetadataValue(
      refusedCommitsKey(CORE),
      JSON.stringify([
        { sessionId: "s-a", commit: COMMIT, at: minutesAgo(100), by: "u-power", decisionId: question, undoneBy: "d".repeat(40) },
        { sessionId: "s-b", commit: other, at: minutesAgo(100), by: "u-power", decisionId: question }
      ])
    );
    createImprovementTaskFromPlaybook({ projectId: CORE, title: "Take out", detail: "d", recommendation: "r", reviewKey: `main-door-undo:${question}:1:1`, sourceSessionId: "app" });
    // Through the work that group of the question held.
    expect((await page()).panel).toMatch(/There is a task for an agent to take out a change a person said no to, since \d\d:\d\d UTC/);
    // Through the undo request of that question and group.
    writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify([{ decisionId: question, group: 1, files: [], culprits: [other], what: ["x"], tries: 0, noOf: { sessionId: "s-b", commit: other } }]));
    expect((await page()).panel).toMatch(/There is a task for an agent to take out a change a person said no to, since \d\d:\d\d UTC/);
    // The done group's own task says nothing.
    writeMetadataValue(refusedCommitsKey(CORE), JSON.stringify([{ sessionId: "s-b", commit: other, at: minutesAgo(100), by: "u-power", decisionId: question, undoneBy: "d".repeat(40) }]));
    expect((await page()).panel).not.toContain("take out");
  });

  it("says a move of main only while the rule is Automatically, reads the rule without writing one, and says nothing for a try that found nothing new", async () => {
    writeMetadataValue(mainMoveKey(CORE), JSON.stringify({ phase: "waiting", at: minutesAgo(5), reason: "the tests on GitHub have not passed yet for the newest work" }));
    const before = JSON.stringify(getInterventionPolicy(CORE) ?? null);
    expect((await page()).panel).not.toContain("main branch");
    expect(JSON.stringify(getInterventionPolicy(CORE) ?? null)).toBe(before);
    mainMove({ phase: "waiting", at: minutesAgo(5), reason: "the tests on GitHub have not passed yet for the newest work" });
    let { panel } = await page();
    expect(panel).toContain("Finished work has not gone to the main branch yet. The app recorded why at");
    expect(panel).toContain("the tests on GitHub have not passed yet for the newest work");
    mainMove({ phase: "waiting", at: minutesAgo(5), reason: NOTHING_NEW_REASON });
    expect((await page()).panel).not.toContain("main branch");
    // The reason as records-fixes' `inspectFailure` (lib/auto-update/main-move.ts) writes it, and as earlier code wrote it.
    for (const reason of ["no GitHub connection for the project's organisation", inspectFailure("fatal: unexpected answer").reason, "GitHub could not be read: The network is down."]) {
      mainMove({ phase: "waiting", at: minutesAgo(5), reason });
      ({ panel } = await page());
      expect(panel).toContain("The app could not check whether finished work can go to the main branch. It recorded why at");
      expect(panel).not.toContain("has not gone to the main branch");
    }
    mainMove({ phase: "pushing", at: minutesAgo(1) });
    expect((await page()).panel).toContain("Putting finished work on the main branch started at");
  });

  it("says nothing of main for a project with no stored rule, and does not store one", () => {
    const other = "p-no-policy";
    expect(getInterventionPolicy(other)).toBeUndefined();
    writeMetadataValue(mainMoveKey(other), JSON.stringify({ phase: "refused", at: minutesAgo(5), reason: "GitHub did not accept the change" }));
    const viewer = { userId: "u-power", members: { projectIds: null }, inbox: { projectIds: null }, pipeline: { projectIds: null } } as never;
    const panel = describeNow(readNow([{ id: other, name: "Other" }], viewer), new Date());
    expect(JSON.stringify(panel)).not.toContain("main branch");
    expect(getInterventionPolicy(other)).toBeUndefined();
  });

  it("links a stopped move of main to its notice on the Dashboard, and says the operator has to take out what nothing takes out any more", async () => {
    const { item: notice } = createAttentionItem({ projectId: CORE, severity: "warning", title: "Finished work did not go to the main branch", detail: "d", key: "main-move/refused" });
    mainMove({ phase: "refused", at: minutesAgo(5), reason: "GitHub did not accept the change" });
    let { panel, html } = await page();
    expect(panel).toContain("Finished work did not go to the main branch: the app stopped at");
    expect(html).toContain(`href="/dashboard?att_q=${notice.id}#attention"`);
    mainMove({ phase: "refused", at: minutesAgo(5), reason: NOTHING_TAKES_IT_OUT_REASON });
    ({ panel, html } = await page());
    expect(panel).toContain("Finished work does not go to the main branch: the shared version holds work that was kept out before, and nothing is under way to take it out. The operator has to take it out before anything after it goes there.");
    expect(panel).not.toContain("a person said no to");
    expect(html).toContain(`href="/dashboard?att_q=${notice.id}#attention"`);
  });

  it("sorts held work by the day's question's own conditions, says each once, and says where an answer is still to be carried out", async () => {
    const yes = heldForDay("needs_person");
    const owners = heldForDay("not_reviewed");
    const ownersLong = heldForDay("not_reviewed", longHeld);
    const retrying = heldForDay("unchecked", { unchecked: { failures: 2 } });
    const unchecked = heldForDay("unchecked", { unchecked: { failures: 3 } });
    const refused = heldForDay("carries_refused");
    const behind = integrating("awaiting_review", CORE, 20, undefined, { waitsFor: { sessionId: yes, commit: COMMIT, what: ["x"], in: "b".repeat(40) } });
    // A carried refusal that is a person's is said so; one whose refusal is gone or not a person's is "kept out before".
    writeMetadataValue(refusedCommitsKey(CORE), JSON.stringify([{ sessionId: "s-x", commit: COMMIT, at: minutesAgo(100), by: "u-power", decisionId: "d-3" }]));
    const keptBefore = heldForDay("carries_refused", {}, refusedCarryDetail("s-y", COMMIT));
    const answered = heldForDay("needs_person");
    unfinishedAnswer(answered, "allow");
    const { panel } = await page();
    expect(panel).toContain(`The finished work of ${yes} and ${ownersLong} waits for a person's yes in the day's question before they are added to the shared version, the first held since`);
    expect(panel).toContain(`The finished work of ${owners} is held for a person's yes, but an owner could not look at it yet and tries again first.`);
    expect(panel).toContain(`The finished work of ${retrying} is held because the app could not check everything about it. The app tries to check it again by itself.`);
    expect(panel).toContain(`The finished work of ${unchecked} is held because the app could not check everything about it, even after trying again. The app looks at it again by itself, less often each time and then about once a day.`);
    expect(panel).toContain(`The finished work of ${refused} contains work a person said no to, so it is held.`);
    expect(panel).toContain(`The finished work of ${keptBefore} contains work that was kept out before, so it is held.`);
    expect(panel).toContain(`The finished work of ${behind} is not added yet: it contains work of ${yes} that still waits itself.`);
    expect(panel).toContain(`The answer to the day's question about the finished work of ${answered} is still to be carried out. The app tries again by itself.`);
    expect(panel).not.toContain(`${answered} waits for a person's yes`);
    // Not counted again as waiting for a person.
    expect(panel).not.toContain("accepted work waits for a person");
  });

  it("says there is a task to do kept-out work again without the refused part only while that task is open, and never who chose to keep it out", async () => {
    const redone = redoneWithoutRefused();
    integrating("awaiting_review", CORE, 20, undefined, { reacceptanceRequired: true, personNo: { at: minutesAgo(10), commits: [COMMIT], keepOut: true } });
    const { panel } = await page();
    expect(panel).toContain("2 pieces of finished work are kept out of the shared version until a person accepts them as finished again. For 1 of them there is a task to do it again without the part that was refused.");
    expect(panel).not.toContain("chose");
    const redo = listImprovementTasks("all").find((task) => task.reviewKey === `redo-without:${redone}:${COMMIT}`)!;
    patchImprovementTask(redo.id, { status: "deployed" } as never);
    const after = (await page()).panel;
    expect(after).toContain("2 pieces of finished work are kept out of the shared version until a person accepts them as finished again.");
    expect(after).not.toContain("a task to do");
  });

  it("says the server has asked the app to start nothing new, in every project, with no end promised", async () => {
    quiesce(45);
    const { panel } = await page();
    expect(panel.match(/The server has asked the app to start nothing new so that it can update the app: /g)).toHaveLength(2);
    expect(panel).not.toContain("at the latest");
  });

  it("says the server's own update state on the factory's project only", () => {
    updaterReport("needs_person");
    const viewer = { userId: "u-power", members: { projectIds: null }, inbox: { projectIds: null }, pipeline: { projectIds: null } } as never;
    const panel = describeNow(readNow([{ id: TEMPLATE_PROJECT_ID, name: "Recursive Factory" }, { id: CORE, name: "Recursive Core" }], viewer), new Date());
    expect(panel.groups.map((group) => group.projectId)).toEqual([TEMPLATE_PROJECT_ID]);
    expect(panel.groups[0]!.lines[0]!.text).toBe("The server does not update the app by itself now, and only a person can change that. The Server Updates part of this project's page says why.");
    updaterReport("switched_off");
    const off = describeNow(readNow([{ id: TEMPLATE_PROJECT_ID, name: "Recursive Factory" }], viewer), new Date()).groups[0]!.lines[0]!;
    expect(off).toMatchObject({ tone: "waiting", text: "Automatic updates of the app are switched off on the server, so it is not updated by itself." });
  });
});

/**
 * Every value of the statuses below that means work or waiting must make the panel say something, never "Nothing is
 * running and nothing is waiting.". The maps are typed by the status unions and compared with the app's own value lists
 * where they exist, so a new value fails here (and in the type check) until someone decides what the panel says. A `null`
 * entry is a status that means neither, with the reason beside it.
 */
describe("the quiet sentence never hides work or waiting", () => {
  const QUIET = "What the app is doing now Nothing is running and nothing is waiting.";
  type Seed = (() => void) | null;
  const approvedPlan = () => setSessionPlan(session().id, "Plan");

  const sessionStatuses: Record<Session["status"], Seed> = {
    refining: () => void session(),
    approved: approvedPlan,
    executing: () => void executing(),
    completed: null, // finished; what follows (a merge, a look back) has statuses of its own below
    failed: null // ended
  };
  const mergeStatuses: Record<IntegrationState["status"], Seed> = {
    queued: () => void integrating("queued"),
    merging: () => void integrating("merging"),
    merged: null, // done
    conflict: () => void integrating("conflict"),
    checks_failed: () => void integrating("checks_failed"),
    changes_requested: () => void integrating("changes_requested"),
    awaiting_review: () => void integrating("awaiting_review"),
    escalated: () => void integrating("escalated")
  };
  const runStatuses: Record<PlaybookRunStatus, Seed> = {
    queued: () => void createPlaybookRun({ playbookId: makePlaybook({ name: "Daily" }).id, trigger: "manual" }),
    running: () => {
      const run = createPlaybookRun({ playbookId: makePlaybook({ name: "Daily" }).id, trigger: "manual" })!;
      updatePlaybookRun(run.id, { status: "running", startedAt: minutesAgo(1) });
    },
    completed: null,
    failed: null,
    stopped_budget: null,
    stopped_timeout: null
  };
  const reflectionStatuses: Record<NonNullable<Session["reflectionStatus"]>, Seed> = {
    pending: () => void updateSessionReflectionStatus(completed(), "pending"),
    running: () => void updateSessionReflectionStatus(completed(), "running"),
    completed: null,
    failed: null, // the session page offers a retry
    skipped: null
  };
  const taskStatuses: Record<ImprovementTask["status"], Seed> = {
    queued: () => void tasks(1),
    // Worked on in a session, whose own status is shown; here the session record is gone.
    testing: () => void patchImprovementTask(tasks(1)[0]!.id, { status: "testing", dispatchSessionId: "s-gone" }),
    approved: null, // no code sets it any more (`git grep 'status: "approved"' lib` finds only sessions and reviews)
    deployed: null,
    rejected: null
  };
  const dispatchStates: Record<NonNullable<ImprovementTask["dispatchState"]>, Seed> = {
    planning: () => void patchImprovementTask(tasks(1)[0]!.id, { dispatchState: "planning" }),
    declined: () => void patchImprovementTask(tasks(1)[0]!.id, { dispatchState: "declined" }),
    blocked: () => void patchImprovementTask(tasks(1)[0]!.id, { dispatchState: "blocked" })
  };

  // The second batch's records. Held work in the day's question, by kind, and what holds it otherwise.
  const heldWork: Record<"yes" | "ownersWaiting" | "retrying" | "unchecked" | "refused" | "keptBefore" | "answered" | "waitsBehind" | "keptOut" | "keptOutWithKeepOut" | "keptOutRedone", Seed> = {
    yes: () => void heldForDay("needs_person"),
    ownersWaiting: () => void heldForDay("not_reviewed"),
    retrying: () => void heldForDay("unchecked", { unchecked: { failures: 1 } }),
    unchecked: () => void heldForDay("unchecked", { unchecked: { failures: 3 } }),
    answered: () => unfinishedAnswer(heldForDay("needs_person"), "send_back"),
    keptOutRedone: () => void redoneWithoutRefused(),
    refused: () => {
      writeMetadataValue(refusedCommitsKey(CORE), JSON.stringify([{ sessionId: "s-x", commit: COMMIT, at: minutesAgo(100), by: "u-power", decisionId: "d-3" }]));
      heldForDay("carries_refused");
    },
    keptBefore: () => void heldForDay("carries_refused"),
    waitsBehind: () => void integrating("awaiting_review", CORE, 20, undefined, { waitsFor: { sessionId: "s-other", what: ["x"], in: COMMIT } }),
    keptOut: () => void integrating("awaiting_review", CORE, 20, undefined, { reacceptanceRequired: true, personNo: { at: minutesAgo(10), commits: [COMMIT] } }),
    keptOutWithKeepOut: () => void integrating("awaiting_review", CORE, 20, undefined, { reacceptanceRequired: true, personNo: { at: minutesAgo(10), commits: [COMMIT], keepOut: true } })
  };
  const takingOut: Record<"undoForNo" | "undoForNoNotAPerson" | "undoneBy" | "appOwn" | "undoNamingNoSession" | "agent", Seed> = {
    undoForNo: () => undoFiled(completed()),
    undoForNoNotAPerson: () => undoFiled(completed(), 90, null),
    undoneBy: null, // done: the app's undo stands (a test below checks it says nothing)
    appOwn: () => writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify([{ decisionId: "kept:1", files: [], culprits: [COMMIT], what: ["x"], tries: 0, only: true }])),
    undoNamingNoSession: () => writeMetadataValue(mainDoorRevertsKey(CORE), JSON.stringify([{ decisionId: "d-2", files: [], culprits: [COMMIT], what: ["x"], tries: 0 }])),
    agent: () => void createImprovementTaskFromPlaybook({ projectId: CORE, title: "Undo", detail: "d", recommendation: "r", reviewKey: "main-door-undo:d-1:0:1", sourceSessionId: "app" })
  };
  const mainMovePhases: Record<NonNullable<MainMoveRecord["phase"]>, Seed> = {
    pushing: () => mainMove({ phase: "pushing", at: minutesAgo(1) }),
    waiting: () => mainMove({ phase: "waiting", at: minutesAgo(1), reason: "the tests on GitHub have not passed yet for the newest work" }),
    refused: () => mainMove({ phase: "refused", at: minutesAgo(1), reason: "GitHub did not accept the change" }),
    moved: null // done: nothing runs or waits
  };
  const mainMoveStops: Record<"nothingTakesItOut" | "noGitHubConnection" | "gitHubUnreadable", Seed> = {
    nothingTakesItOut: () => mainMove({ phase: "refused", at: minutesAgo(1), reason: NOTHING_TAKES_IT_OUT_REASON }),
    noGitHubConnection: () => mainMove({ phase: "waiting", at: minutesAgo(1), reason: "no GitHub connection for the project's organisation" }),
    gitHubUnreadable: () => mainMove({ phase: "waiting", at: minutesAgo(1), reason: "GitHub could not be read: x" })
  };
  const serverUpdates: Record<"quiesced", Seed> = { quiesced: () => quiesce(30) };
  /** The updater's report, on the factory's own project (read through `readNow`, since no seeded member belongs to it). */
  const updaterOutcomes: Record<UpdaterOutcome, Seed> = {
    updating: () => updaterReport("updating"),
    stopped_after_failures: () => updaterReport("stopped_after_failures"),
    needs_person: () => updaterReport("needs_person"),
    no_record: () => updaterReport("no_record"),
    hand_deploy_seen: () => updaterReport("hand_deploy_seen"),
    main_rewritten: () => updaterReport("main_rewritten"),
    disk_low: () => updaterReport("disk_low"),
    nothing_running: () => updaterReport("nothing_running"),
    switched_off: () => updaterReport("switched_off"),
    // Neither an update under way nor one that only a person can let happen: the project page's Server Updates part says them.
    up_to_date: null, // nothing to do
    busy: null, // waits for the app to be idle by itself
    quiescing: null, // its request to start nothing new has its own line (`quiesced` above)
    gave_up_waiting: null, // tries again by itself in 3 hours
    rolled_back: null, // new tasks are on hold: the hold has its line and the notice says why
    ci_waiting: null, // waits for GitHub's tests by itself
    ci_failed: null, // waits for a fixed version by itself
    github_unreachable: null, // tries again by itself in 5 minutes
    policy_off: null, // a person's own setting on the Autonomy page
    check_failed: null, // tries again by itself; a person only if it lasts an hour
    hand_deploy_running: null, // waits for a person's update by hand to end
    door_waiting: null, // the day's question has its own line in "Needs your decision"
    door_unchecked: null, // tries again by itself; a person only if it lasts a day
    door_unavailable: null // tries again by itself; a person only if it lasts a day
  };

  it("covers every value the app lists", () => {
    expect(Object.keys(updaterOutcomes).sort()).toEqual([...UPDATER_OUTCOMES].sort());
    expect(Object.keys(sessionStatuses).sort()).toEqual(Object.keys(SESSION_STATUS_LABELS).sort());
    expect(Object.keys(mergeStatuses).sort()).toEqual(Object.keys(INTEGRATION_STATUS_LABELS).sort());
    expect(Object.keys(runStatuses).sort()).toEqual(Object.keys(RUN_STATUS_LABELS).sort());
    expect(Object.keys(taskStatuses).sort()).toEqual([...LIST_SPECS.tasks.statuses].sort());
  });

  const cases = [
    ...Object.entries(sessionStatuses).map(([value, seed]) => [`session ${value}`, seed] as [string, Seed]),
    ...Object.entries(mergeStatuses).map(([value, seed]) => [`merge ${value}`, seed] as [string, Seed]),
    ...Object.entries(runStatuses).map(([value, seed]) => [`run ${value}`, seed] as [string, Seed]),
    ...Object.entries(reflectionStatuses).map(([value, seed]) => [`reflection ${value}`, seed] as [string, Seed]),
    ...Object.entries(taskStatuses).map(([value, seed]) => [`task ${value}`, seed] as [string, Seed]),
    ...Object.entries(dispatchStates).map(([value, seed]) => [`task marked ${value}`, seed] as [string, Seed]),
    ...Object.entries(heldWork).map(([value, seed]) => [`held work ${value}`, seed] as [string, Seed]),
    ...Object.entries(takingOut).map(([value, seed]) => [`taking out ${value}`, seed] as [string, Seed]),
    ...Object.entries(mainMovePhases).map(([value, seed]) => [`main move ${value}`, seed] as [string, Seed]),
    ...Object.entries(mainMoveStops).map(([value, seed]) => [`main move stopped: ${value}`, seed] as [string, Seed]),
    ...Object.entries(serverUpdates).map(([value, seed]) => [`server update ${value}`, seed] as [string, Seed])
  ].flatMap(([name, seed]) => (seed ? [[name, seed] as [string, () => void]] : []));

  it.each(cases)("%s", async (_name, seed) => {
    await signIn("power");
    // The panel says nothing when nothing is there.
    expect((await page()).panel).toBe(QUIET);
    seed();
    const { panel } = await page();
    expect(panel).not.toContain("Nothing is running and nothing is waiting.");
  });

  const viewer = { userId: "u-power", members: { projectIds: null }, inbox: { projectIds: null }, pipeline: { projectIds: null } } as never;
  const factory = () => describeNow(readNow([{ id: TEMPLATE_PROJECT_ID, name: "Recursive Factory" }], viewer), new Date());
  const updaterCases = Object.entries(updaterOutcomes).flatMap(([value, seed]) => (seed ? [[`updater ${value}`, seed] as [string, () => void]] : []));

  it.each(updaterCases)("%s", (_name, seed) => {
    expect(factory().quiet).toBe("Nothing is running and nothing is waiting.");
    seed();
    expect(factory().quiet).toBeUndefined();
  });

  it("says nothing of a report that means neither, a try at main that found nothing new or moved, or main while its rule asks a person", async () => {
    await signIn("power");
    for (const outcome of Object.keys(updaterOutcomes) as UpdaterOutcome[]) {
      if (updaterOutcomes[outcome]) continue;
      updaterReport(outcome);
      expect(factory().quiet, outcome).toBe("Nothing is running and nothing is waiting.");
    }
    updaterReport("needs_person", 61);
    expect(factory().groups[0]!.lines[0]!.text).toMatch(/^The server has not reported on updates since/);
    mainMove({ phase: "waiting", at: minutesAgo(1), reason: NOTHING_NEW_REASON });
    expect((await page()).panel).toBe(QUIET);
    mainMove({ phase: "moved", at: minutesAgo(1), from: COMMIT, to: COMMIT });
    expect((await page()).panel).toBe(QUIET);
    applyPolicyChange(CORE, { preset: "balanced", overrides: {} }, "u-admin");
    writeMetadataValue(mainMoveKey(CORE), JSON.stringify({ phase: "refused", at: minutesAgo(1), reason: "x" }));
    expect((await page()).panel).toBe(QUIET);
  });

  it("says nothing of refused work whose undo stands, though its undo request is still listed", async () => {
    await signIn("power");
    // A session record is not needed for either.
    undoFiled("s-done", 90, "u-power", { undoneBy: "d".repeat(40) });
    expect((await page()).panel).toBe(QUIET);
  });
});

describe("completed work not on GitHub yet, read from the stored records", () => {
  beforeEach(() => signIn("power"));

  const held = (id: string, push: Partial<NonNullable<Session["branchPush"]>>) =>
    patchSession(id, { branchPush: { status: "skipped", reason: "unchecked", actorUserId: "u-power", message: "m", at: minutesAgo(5), ...push } });

  it("says which completed work the app checks by itself, which waits for a yes with a link, and which it cannot check", async () => {
    const unchecked = completed();
    held(unchecked, {});
    const asked = completed();
    held(asked, { reason: "needs_yes" });
    patchSession(asked, { publishCheck: { commit: COMMIT, from: COMMIT, effects: [], at: minutesAgo(5) } });
    const { item: question } = requestDecision({ projectId: CORE, dedupeKey: `publish:${asked}:${COMMIT}`, title: "Needs your yes: publish", question: "q", context: "c", options: [{ id: "allow", label: "Publish it", description: "d" }], ruleId: "must_ask:credentials", action: { type: "record_only", topic: "publish", sessionId: asked, commit: COMMIT } });
    const closed = completed();
    held(closed, { reason: "needs_yes" });
    const stuck = completed();
    held(stuck, { tries: 3 });
    const { panel, html } = await page();
    expect(panel).toContain(`The branch of ${unchecked} is not on GitHub yet: the app has not checked it yet. It does so by itself on its next pass, then publishes it or asks a person first.`);
    expect(panel).toContain(`The branch of ${asked} waits for a person's yes before it is published on GitHub. A person has to answer the question about it.`);
    expect(html).toContain(`href="/dashboard?dec_q=${question.id}#decision-${question.id}"`);
    expect(html).toContain(`id="decision-${question.id}"`);
    expect(panel).toContain(`The branch of ${closed} is not on GitHub: it holds something only a person decides before it is published, and no question about it is open.`);
    expect(html).toContain(`href="/projects/${CORE}/sessions/${closed}"`);
    expect(panel).toContain(`The branch of ${stuck} is not on GitHub: the app cannot tell which version it would publish`);
    expect(html).toContain(`href="/projects/${CORE}/sessions/${stuck}"`);
    expect(panel).not.toContain(`The branch of ${stuck} is not on GitHub yet`);
  });

  it("says nothing of work kept unpublished by a person, a push nobody asked for, or a session still running", async () => {
    held(completed(), { reason: "kept" });
    held(completed(), { actorUserId: undefined });
    const running = executing("working");
    live.add(running);
    held(running, {});
    expect((await page()).panel).not.toContain("GitHub");
  });
});
