/**
 * The Dashboard's "What the app is doing now" panel and the Running Sessions card, read from stored records: today's
 * state (work being added, no session running, 89 tasks held), access by project, an unreadable switch, a failed read,
 * owners reviewing, and sessions in each state.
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
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: ({ intervalMs }: { intervalMs?: number }) => <i data-auto-refresh={intervalMs} /> }));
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
import { getDb } from "@/lib/db/connection";
import { holdNewTasks, pauseDispatch } from "@/lib/dispatch/pause";
import * as mockDb from "@/lib/mock-db";
import {
  createDecisionItem,
  createImprovementTaskFromPlaybook,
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
import type { IntegrationState } from "@/lib/types";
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

function integrating(status: IntegrationState["status"], projectId = CORE, startedMinutesAgo = 12, prompt?: string) {
  const created = session(projectId, prompt);
  const at = minutesAgo(startedMinutesAgo);
  // The panel reads the integration state whatever the session's own status is.
  patchSession(created.id, { integrationState: { status, attempts: 0, queuedAt: at, updatedAt: at } });
  return created.id;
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
    expect(panel).toMatch(/^What the app is doing now Recursive Core Adding the finished work of s-\S+ to the shared version \(rf\/integration\) since (\d+ \w+ \d+, )?\d\d:\d\d UTC\. Task: “Fix the question text”/);
    expect(panel).toMatch(/New tasks are on hold since (\d+ \w+ \d+, )?\d\d:\d\d UTC: 89 queued tasks are not planned while it lasts\. Reason given: “Rework of the workflow first\.”/);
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

  it("refreshes by itself, as holds and time limits change no watched record", async () => {
    expect((await page()).html).toContain('data-auto-refresh="60000"');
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

  it("keeps a task that may start as queued", async () => {
    await signIn("power");
    tasks(2);
    expect((await page()).line).toBe("2 tasks queued");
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
    expect(panel).toContain("Security Audit Workspace Adding the finished work");
    expect(panel).not.toContain("Recursive Core");
  });

  it("counts held tasks only for a viewer who may see the pipeline", async () => {
    tasks(3);
    holdNewTasks(CORE, "r", "u-admin");
    await signIn("dev");
    const dev = await page();
    expect(dev.panel).toContain("New tasks are on hold since");
    expect(dev.panel).toContain("no queued task is planned while it lasts.");
    expect(dev.panel).not.toContain("3 queued tasks");
    expect(dev.line).toBeUndefined();
    await signIn("power");
    expect((await page()).panel).toContain("3 queued tasks are not planned while it lasts.");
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
    expect(panel).toContain("New tasks are on hold: the stored setting could not be read, so it counts as on, and 4 queued tasks are not planned while it lasts.");
    expect(line).toBe("4 tasks on hold");
  });

  it("counts tasks under a pause as on hold, and says what the pause stops", async () => {
    tasks(2);
    pauseDispatch(CORE, "Cleanup", "u-admin");
    const { panel, line } = await page();
    expect(panel).toContain("New work is paused since");
    expect(panel).toContain("Reason given: “Cleanup”");
    expect(line).toBe("2 tasks on hold");
  });

  it("counts a task with a later date of its own as on hold, and names the date", async () => {
    const [dated, free] = tasks(2);
    patchImprovementTask(dated!.id, { holdUntil: "2099-01-02T03:04:00.000Z", holdReason: "failure" });
    void free;
    const { panel, line } = await page();
    expect(panel).toContain("1 queued task waits for a later date of its own; the earliest is 2 Jan 2099, 03:04 UTC.");
    expect(line).toBe("1 task on hold · 1 task queued");
  });

  it("counts a declined and a blocked task as on hold, with their reasons", async () => {
    const [declined, blocked] = tasks(2);
    patchImprovementTask(declined!.id, { dispatchState: "declined" });
    patchImprovementTask(blocked!.id, { dispatchState: "blocked" });
    const { panel, line } = await page();
    expect(panel).toContain("1 queued task is not planned: a person's answer declined it.");
    expect(panel).toContain("1 queued task waits for a person's answer before it is planned again.");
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
    expect(panel).toContain("Recursive Core Adding the finished work");
    expect(panel).toContain("Security Audit Workspace The app could not read what is happening in this project.");
    expect(panel).not.toContain("Nothing is running");
  });
});

describe("what runs", () => {
  beforeEach(() => signIn("power"));

  it("tells working sessions, interrupted ones and ones between turns apart", async () => {
    live.add(executing());
    live.add(executing("working"));
    executing("working");
    executing("idle");
    const { panel } = await page();
    expect(panel).toContain("Work is running in 2 sessions.");
    expect(panel).toContain("1 session stopped in the middle of a turn and waits to be resumed.");
    expect(panel).toContain("1 session has finished its turn; no agent is working in it now.");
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
    expect(panel).toMatch(/Adding the finished work of s-\S+ to the shared version \(rf\/integration\) since [^.]+\. Now: the Architect is reviewing the combined result\./);
    expect(panel).toContain("The Security Owner is reviewing the plan of s-plan since");
    expect(panel).toContain(`The Quality Manager is checking the finished work of ${other} since`);
    expect(panel.match(/Architect/g)).toHaveLength(1);
  });

  it("says a merge with nothing recorded for 90 minutes has taken unusually long, and counts an owner run since as progress", async () => {
    const stuck = integrating("merging", CORE, 120);
    expect((await page()).panel).toContain(`Adding the finished work of ${stuck} to the shared version (rf/integration) has taken unusually long`);
    const owner = makePlaybook({ name: "Architect" });
    const run = createPlaybookRun({ playbookId: owner.id, trigger: "event", owner: { kind: "review", sessionId: stuck, asker: { type: "system" } } })!;
    updatePlaybookRun(run.id, { status: "completed", startedAt: minutesAgo(30), finishedAt: minutesAgo(20) });
    const { panel } = await page();
    expect(panel).toContain(`Adding the finished work of ${stuck} to the shared version (rf/integration) since`);
    expect(panel).not.toContain("unusually long");
  });

  it("lists accepted work waiting its turn, and work waiting for a person", async () => {
    integrating("merging", CORE, 2);
    integrating("queued", CORE, 1);
    integrating("awaiting_review", CORE, 30);
    integrating("escalated", CORE, 30);
    const { panel } = await page();
    expect(panel).toContain("1 more piece of accepted work waits to be added to the shared version, queued since");
    expect(panel).toContain("2 pieces of accepted work wait for a person before they are added to the shared version.");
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
    expect(panel).toContain("1 plan is being written.");
    expect(panel).toContain("1 plan waits for its turn to be written.");
    expect(panel).toContain("1 approved plan waits to start. The app's reason: “This project is already running 2 of 2 sessions at once.”");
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
