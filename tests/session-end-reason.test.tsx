/** A rejected plan reads "Rejected" and a Stop reads "Stopped"; only errors read "Failed". Nobody is named. */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("@/app/components/claude-chat", () => ({ ClaudeChat: () => <div>LIVE-CHAT</div> }));
vi.mock("@/components/feedback-slot", () => ({ FeedbackSlot: () => null, isRecent: () => false }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/background-runtime", () => ({
  startAgentInBackground: vi.fn(async () => ({ ok: true, runtimeSessionId: "rs-1", alreadyRunning: true }))
}));

import { answerDecisionAction } from "@/app/(workspace)/autonomy/actions";
import DashboardPage from "@/app/(workspace)/dashboard/page";
import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import { setStatusAction } from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/actions";
import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import NewSessionPage from "@/app/(workspace)/projects/[projectId]/sessions/new/page";
import ProjectSessionsPage from "@/app/(workspace)/projects/[projectId]/sessions/page";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import * as decisions from "@/lib/autonomy/decisions";
import { requestDecision } from "@/lib/autonomy/decisions";
import * as mainDoor from "@/lib/must-ask/main-door";
import { resumeIntegrations, reviewWaitsAgain } from "@/lib/integration";
import { replanAfterOwnerReview } from "@/lib/autonomy/dispatcher";
import {
  CURRENT_DATA_SCHEMA_VERSION,
  createImprovementTaskFromPlaybook,
  createSession,
  answerDecisionItem,
  getAttentionItem,
  getImprovementTask,
  patchImprovementTask,
  getDataSchemaVersionForTests,
  getSessionById,
  listAttentionItems,
  patchSession,
  recordSessionEnd,
  resolveAttentionItem,
  runDataUpgrades,
  setDecisionOutcome,
  setSessionPlan,
  transitionSessionStatus,
  updateSessionReflectionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { getDb } from "@/lib/db/connection";
import { collectSessions } from "@/lib/playbooks/collectors/sessions";
import { computeSessionSuccessRate } from "@/lib/session-metrics";
import { END_SENTENCES, STOP_ALREADY_FAILED_OUTCOME, STOP_CLOSED_OUTCOME, STOPPED_OUTCOME, sessionLabel } from "@/lib/session-status";
import type { DecisionAction, Session } from "@/lib/types";
import { PROJECT, clearBusyProject, executingSession } from "./autonomy-helpers";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
};

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return (error as { digest?: string } | undefined)?.digest?.split(";")[2] ?? String(controlFlowOutcome(error)?.redirectTo);
}

async function signInAs(account: "admin" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

beforeEach(async () => {
  clearBusyProject();
  await signInAs("admin");
});

const params = Promise.resolve({ projectId: PROJECT });
const sessionPage = async (sessionId: string, projectId = PROJECT) =>
  renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId, sessionId }) }));
const list = async (status?: string) => renderToStaticMarkup(await ProjectSessionsPage({ params, searchParams: Promise.resolve(status ? { status } : {}) }));
const listed = (markup: string, id: string) => markup.includes(`/sessions/${id}"`);
/** The badge in the list row of this session. */
const rowBadge = (markup: string, id: string) => new RegExp(`/sessions/${id}"[\\s\\S]*?<span class="([^"]*)">([^<]*)</span>`).exec(markup)!.slice(1);
/** The badge at the top of the session page. */
const topBadge = (markup: string) => /<header[\s\S]*?<span class="([^"]*)">([^<]*)<\/span>[\s\S]*?<\/header>/.exec(markup)!.slice(1);

function approvedSession(dispatched = true) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Work" });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  if (dispatched) patchSession(session.id, { dispatchedTaskIds: ["it-x1"] });
  return session.id;
}

let decisionNumber = 0;
function question(sessionId: string, type: "approve_plan" | "accept_work" | "agent_question" | "resume_session", ruleId = "escalation", projectId = PROJECT) {
  const option = type === "approve_plan" ? "reject" : "stop";
  const action = { type, sessionId } as DecisionAction;
  return requestDecision({
    projectId,
    dedupeKey: `end:${sessionId}:${(decisionNumber += 1)}`,
    title: "Question",
    question: "What now?",
    context: "c",
    options: [
      { id: option, label: "Stop", description: "d" },
      { id: "approve", label: "Approve", description: "d" }
    ],
    ruleId: ruleId as never,
    action
  }).item;
}

const answer = (itemId: string, optionId: string) => redirectOf(answerDecisionAction(form({ itemId, optionId })));

function rejectedByDecision() {
  const id = approvedSession();
  return answer(question(id, "approve_plan").id, "reject").then(() => id);
}

async function rejectedOnPage() {
  const id = approvedSession();
  await redirectOf(setStatusAction(form({ projectId: PROJECT, sessionId: id, status: "refining" })));
  return id;
}

async function stopped() {
  const id = executingSession().id;
  await answer(question(id, "accept_work").id, "stop");
  return id;
}

function errored() {
  const id = executingSession().id;
  transitionSessionStatus(id, "failed", { errorSummary: "Boom" });
  return id;
}

async function markedFailed() {
  const id = executingSession().id;
  await redirectOf(setStatusAction(form({ projectId: PROJECT, sessionId: id, status: "failed", errorSummary: "Broke" })));
  return id;
}

describe("how a session that ended is shown", () => {
  it.each([
    ["the session page's Reject", rejectedOnPage, "rejected", "Rejected", "Its plan was rejected."],
    ["a rejected plan question", rejectedByDecision, "rejected", "Rejected", "Its plan was rejected."],
    ["a Stop from a question", stopped, "stopped", "Stopped", "It was stopped."]
  ] as const)("%s reads neutrally in the list, badge and banner", async (_name, end, reason, label, sentence) => {
    const id = await end();
    expect(getSessionById(id)).toMatchObject({ status: "failed", endReason: reason });
    const [classes, text] = rowBadge(await list(), id);
    expect(text).toBe(label);
    expect(classes).toContain("border-neutral-700 text-muted");
    expect(classes).not.toContain("danger");

    const html = await sessionPage(id);
    expect(topBadge(html)).toEqual([expect.stringContaining("border-neutral-700 text-muted"), label]);
    expect(html).toContain(sentence);
    expect(html).not.toContain("Session Failed");
    expect(html).not.toContain("Mark Failed");
    expect(html).not.toContain("errorSummary");
    expect(html).toContain("Mark Completed");
    expect(html).toContain("LIVE-CHAT");
    expect(/<button[^>]*class="rf-button-secondary"[^>]*>Retry Session</.test(html)).toBe(true);
    // Nobody is named.
    const banner = new RegExp(`<div class="border-l-4 border-neutral-700 bg-panel p-4"><p[^>]*>${sentence.replace(".", "\\.")}</p>`);
    expect(banner.test(html)).toBe(true);
    expect(html).not.toContain("u-admin");
  });

  it.each([
    ["an agent error", errored],
    ["Mark Failed", markedFailed]
  ])("%s reads Failed", async (_name, end) => {
    const id = await end();
    expect(getSessionById(id)?.endReason).toBeUndefined();
    const [classes, text] = rowBadge(await list(), id);
    expect([text, classes.includes("text-danger")]).toEqual(["Failed", true]);
    const html = await sessionPage(id);
    expect(html).toContain("Session Failed");
    expect(html).toContain("Mark Failed");
  });

  it("is separated by the Status filter", async () => {
    const ids = { rejected: await rejectedOnPage(), stopped: await stopped(), failed: errored() };
    for (const filter of ["rejected", "stopped", "failed"] as const) {
      const markup = await list(filter);
      for (const [kind, id] of Object.entries(ids)) expect([filter, kind, listed(markup, id)]).toEqual([filter, kind, filter === kind]);
    }
    const all = await list();
    expect(all).toContain('<option value="rejected">Rejected</option>');
    expect(all).toContain('<option value="stopped">Stopped</option>');
  });

  it.each(["rejected", "stopped"] as const)("shows %s only for a failed session the app did not close", async (reason) => {
    const id = executingSession().id;
    transitionSessionStatus(id, "failed", { endReason: reason });
    const stale = getSessionById(id)!;
    for (const status of ["refining", "approved", "executing", "completed"] as const) {
      expect(sessionLabel({ ...stale, status })).toBe(sessionLabel({ status }));
    }
    expect(sessionLabel({ ...stale, closedReason: "split" })).toBe("Closed");
    patchSession(id, { closedReason: "split" });
    expect(listed(await list(reason), id)).toBe(false);
    const closedPage = await sessionPage(id);
    expect(closedPage).not.toContain(END_SENTENCES[reason]);
    expect(topBadge(closedPage)[1]).toBe("Closed");
    patchSession(id, { closedReason: undefined });
    expect(listed(await list(reason), id)).toBe(true);
  });

  it("does not list or label a session of another status that kept a reason", async () => {
    // Written as an older or unguarded writer would leave it.
    const id = executingSession().id;
    transitionSessionStatus(id, "failed", { endReason: "stopped" });
    writeRaw(id, { status: "completed" });
    expect(listed(await list("stopped"), id)).toBe(false);
    expect(rowBadge(await list(), id)[1]).toBe("Completed");
    expect(await sessionPage(id)).not.toContain("It was stopped.");
  });

  it("keeps an unknown value listed and shown as Failed", async () => {
    const id = errored();
    writeRaw(id, { endReason: "other" as never });
    expect(listed(await list("failed"), id)).toBe(true);
    expect(rowBadge(await list(), id)[1]).toBe("Failed");
  });
});

/** Writes fields of a session record that no app function writes, to stand in for older data. */
function writeRaw(sessionId: string, fields: Partial<Session>) {
  const session = getSessionById(sessionId)!;
  patchSession(sessionId, { ...fields } as never);
  expect(getSessionById(sessionId)).not.toEqual(session);
}

describe("when the reason is set and cleared", () => {
  it("is set only when the session first fails, and a later error does not overwrite it", async () => {
    const id = await stopped();
    transitionSessionStatus(id, "failed", { errorSummary: "Later" });
    expect(getSessionById(id)?.endReason).toBe("stopped");
    transitionSessionStatus(id, "failed", { endReason: "rejected" });
    expect(getSessionById(id)?.endReason).toBe("stopped");

    const error = errored();
    transitionSessionStatus(error, "failed", { endReason: "stopped" });
    expect(getSessionById(error)?.endReason).toBeUndefined();
  });

  it.each(["rejected", "stopped"] as const)("clears %s on a retry, any other status and a new plan", (reason) => {
    const ended = () => {
      const id = executingSession().id;
      transitionSessionStatus(id, "failed", { endReason: reason });
      expect(getSessionById(id)?.endReason).toBe(reason);
      return id;
    };
    for (const status of ["executing", "completed", "refining", "approved"] as const) {
      const id = ended();
      transitionSessionStatus(id, status);
      expect(getSessionById(id)?.endReason).toBeUndefined();
    }
    const id = ended();
    setSessionPlan(id, "Steps:\n1. Again");
    expect(getSessionById(id)).toMatchObject({ status: "approved" });
    expect(getSessionById(id)?.endReason).toBeUndefined();
  });

  it("can still be restarted after a rejection", async () => {
    const id = await rejectedOnPage();
    await redirectOf(setStatusAction(form({ projectId: PROJECT, sessionId: id, status: "executing" })));
    expect(getSessionById(id)).toMatchObject({ status: "executing" });
    expect(getSessionById(id)?.endReason).toBeUndefined();
  });

  it("records only for a failed session that is not closed and has no reason", () => {
    const running = executingSession().id;
    recordSessionEnd(running, "rejected");
    expect(getSessionById(running)?.endReason).toBeUndefined();

    const closed = errored();
    patchSession(closed, { closedReason: "gave_way" });
    recordSessionEnd(closed, "rejected");
    expect(getSessionById(closed)?.endReason).toBeUndefined();

    const id = errored();
    const before = getSessionById(id)!.updatedAt;
    recordSessionEnd(id, "stopped");
    recordSessionEnd(id, "rejected");
    expect(getSessionById(id)).toMatchObject({ endReason: "stopped", updatedAt: before });
    expect(() => recordSessionEnd("s-missing", "stopped")).not.toThrow();
  });

  it("does not record a rejection that released nothing", async () => {
    const id = approvedSession(false);
    await answer(question(id, "approve_plan").id, "reject");
    expect(getSessionById(id)?.status).toBe("approved");
    expect(getSessionById(id)?.endReason).toBeUndefined();
  });

  it("does not record a decision's rejection of a session that had already failed", async () => {
    const id = approvedSession();
    const item = question(id, "approve_plan");
    transitionSessionStatus(id, "failed", { errorSummary: "Boom" });
    await answer(item.id, "reject");
    expect(getSessionById(id)?.endReason).toBeUndefined();
  });

  it("does not label an owners' send-back as Rejected", async () => {
    const id = approvedSession();
    expect(replanAfterOwnerReview(id, ["note"])).toBe(true);
    expect(getSessionById(id)?.status).toBe("failed");
    expect(getSessionById(id)?.endReason).toBeUndefined();
    expect(rowBadge(await list(), id)[1]).toBe("Failed");
  });
});

describe("access", () => {
  const OTHER = "p-security-audit";

  it("is unchanged: a non-member gets neither the list nor the page, and cannot act", async () => {
    const session = createSession({ projectId: OTHER, userId: "u-admin", initialPrompt: "Work" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    patchSession(session.id, { dispatchedTaskIds: ["it-x1"] });
    const item = question(session.id, "approve_plan", "plan_approval", OTHER);
    await signInAs("dev");

    const refused = "/projects?error=project_access_denied";
    expect(await redirectOf(ProjectSessionsPage({ params: Promise.resolve({ projectId: OTHER }), searchParams: Promise.resolve({}) }))).toBe(refused);
    expect(await redirectOf(SessionRunnerPage({ params: Promise.resolve({ projectId: OTHER, sessionId: session.id }) }))).toBe(refused);
    expect(await redirectOf(setStatusAction(form({ projectId: OTHER, sessionId: session.id, status: "refining" })))).toBe(refused);
    expect(await answer(item.id, "reject")).toBe("/dashboard?decisionError=forbidden");
    expect(getSessionById(session.id)?.status).toBe("approved");
    expect(getSessionById(session.id)?.endReason).toBeUndefined();
  });
});

describe("counts", () => {
  it.each(["rejected", "stopped"] as const)("are the same for a %s session as for a failed one", async (reason) => {
    const id = errored();
    const read = async () => ({
      overview: renderToStaticMarkup(await ProjectOverviewPage({ params, searchParams: Promise.resolve({}) })).match(/Success Rate[\s\S]{0,200}?>(\d+%|—)</)?.[1],
      metrics: computeSessionSuccessRate([{ status: "completed" }, getSessionById(id)!]),
      collector: collectSessions({ project: { id: PROJECT }, playbook: { windowHours: 24 }, now: new Date() } as never)
    });
    const before = await read();
    expect(before.overview).toBeDefined();
    expect(before.metrics).toBe(50);
    recordSessionEnd(id, reason);
    expect(await read()).toEqual(before);
  });

  it("differ between the project's success rate and the sessions playbook", async () => {
    const collected = () => collectSessions({ project: { id: PROJECT }, playbook: { windowHours: 24 }, now: new Date() } as never);
    const rate = async () => renderToStaticMarkup(await ProjectOverviewPage({ params, searchParams: Promise.resolve({}) })).match(/Success Rate[\s\S]{0,200}?>(\d+%|—)</)?.[1];
    const failures = () => Number(/(\d+) failed while working/.exec(collected())![1]);
    const start = failures();

    // The demo project's one finished session and no failure yet.
    const before = await rate();
    await rejectedOnPage();
    const afterRejection = await rate();
    expect(afterRejection).not.toBe(before);
    expect(failures()).toBe(start);
    expect(collected()).toContain("closed_without_work=1");

    await stopped();
    expect(await rate()).not.toBe(afterRejection);
    expect(failures()).toBe(start + 1);
    expect(collected()).toContain("closed_without_work=1");
  });

  it("carries the label to the project overview and the new-session page", async () => {
    const id = await rejectedOnPage();
    expect(getSessionById(id)?.endReason).toBe("rejected");
    expect(renderToStaticMarkup(await ProjectOverviewPage({ params, searchParams: Promise.resolve({}) }))).toContain("• Rejected •");
    expect(renderToStaticMarkup(await NewSessionPage({ params, searchParams: Promise.resolve({}) }))).toContain("(Rejected)");
  });
});

describe("the reply to a Stop", () => {
  const ROUTES = [
    ["finished work", "accept_work", "escalation"],
    ["an agent's question", "agent_question", "escalation"],
    ["an interrupted session", "resume_session", "escalation"],
    ["a resume over budget", "resume_session", "spend"]
  ] as const;

  const STATES = [
    ["running", "stopped", STOPPED_OUTCOME, "success"],
    ["already failed", "stop_already_failed", STOP_ALREADY_FAILED_OUTCOME, "warning"],
    ["closed", "stop_closed", STOP_CLOSED_OUTCOME, "warning"]
  ] as const;

  describe.each(ROUTES)("to %s", (_name, type, ruleId) => {
    it.each(STATES)("for a %s session", async (state, code, sentence, tone) => {
      const id = executingSession().id;
      const item = question(id, type, ruleId);
      if (state !== "running") transitionSessionStatus(id, "failed", { errorSummary: "Boom" });
      if (state === "closed") patchSession(id, { closedReason: "split" });
      const before = getSessionById(id)!;

      expect(await answer(item.id, "stop")).toBe(`/dashboard?decision=${code}`);
      const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ decision: code }) }));
      const shown = new RegExp(`<p role="status" class="([^"]*)">${sentence.replace(".", "\\.")}</p>`).exec(html);
      expect(shown?.[1]).toContain(`border-${tone}`);
      expect(html).not.toContain("the work continues");
      if (state === "running") {
        expect(getSessionById(id)).toMatchObject({ status: "failed", endReason: "stopped" });
      } else {
        expect(getSessionById(id)?.endReason).toBeUndefined();
        expect(getSessionById(id)?.plan).toContain("Failure: Boom");
      }
      // The two guarded routes write nothing to a session that has ended.
      if (state !== "running" && (type === "accept_work" || ruleId === "spend")) {
        expect(getSessionById(id)).toEqual(before);
      }
    });
  });

  it.each([
    ["an old agent question", "agent_question"],
    ["an old interrupted-session question", "resume_session"]
  ] as const)("leaves a completed session and its tasks alone on a Stop from %s", async (_name, type) => {
    const id = executingSession().id;
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "u-1", title: "Dispatched task", detail: "d", recommendation: "Change lib/a.ts" })!;
    patchImprovementTask(task.id, { status: "testing", dispatchSessionId: id });
    patchSession(id, { dispatchedTaskIds: [task.id] });
    const item = question(id, type);
    transitionSessionStatus(id, "completed");
    const session = getSessionById(id)!;
    const dispatched = getImprovementTask(task.id)!;

    expect(await answer(item.id, "stop")).toBe("/dashboard?decision=stop_completed");
    expect(getSessionById(id)).toEqual(session);
    // `onSessionFailed` would requeue the task.
    expect(getImprovementTask(task.id)).toEqual(dispatched);
    const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ decision: "stop_completed" }) }));
    const shown = /<p role="status" class="([^"]*)">This session had already completed; nothing was changed\.<\/p>/.exec(html);
    expect(shown?.[1]).toContain("border-warning");
    expect(html).not.toContain("the work continues");
  });

  it("keeps the ordinary reply for a completed session", async () => {
    for (const [, type, ruleId] of [ROUTES[0], ROUTES[3]]) {
      const id = executingSession().id;
      const item = question(id, type, ruleId);
      transitionSessionStatus(id, "completed");
      expect(await answer(item.id, "stop")).toBe("/dashboard?decision=answered");
    }
  });
});

describe("the reply to an answer about held work that could not be carried out", () => {
  function heldQuestion() {
    const id = executingSession().id;
    transitionSessionStatus(id, "completed");
    patchSession(id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: "t-1" } });
    const item = requestDecision({
      projectId: PROJECT,
      dedupeKey: `integration_review:${id}:t-1`,
      title: "Held work",
      question: "What should happen?",
      context: "c",
      options: [{ id: "keep_out", label: "Keep it out", description: "d" }],
      ruleId: "escalation",
      action: { type: "integration_review", sessionId: id, tree: "t-1" }
    }).item;
    return { id, item };
  }
  const shown = async (code: string) => renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({ decision: code }) }));
  const locked = () => {
    throw new Error("database is locked");
  };

  const NOT_FINISHED = "Your answer is saved, but the app could not finish carrying it out.";
  const alert = (html: string, text: string) => new RegExp(`<p role="alert" class="([^"]*)">${text.replace(/\./g, "\\.")}</p>`).exec(html)?.[1];

  it("says that it is saved but not carried out, and asks the same question again", async () => {
    const { id, item } = heldQuestion();
    const spy = vi.spyOn(mainDoor, "markKeptNo").mockImplementation(locked);
    expect(await answer(item.id, "keep_out")).toBe("/dashboard?decision=not_finished");
    spy.mockRestore();
    expect(getSessionById(id)!.integrationState).toMatchObject({ status: "awaiting_review", heldTree: "t-1" });
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id)).toHaveLength(1);
    const html = await shown("not_finished");
    expect(alert(html, `${NOT_FINISHED} It will ask you again.`)).toContain("border-danger");
    expect(html).not.toContain("Your answer was recorded");
  });

  it("asks again at the next scan when the question could not be asked again at once, and only once", async () => {
    const { id, item } = heldQuestion();
    const spies = [vi.spyOn(mainDoor, "markKeptNo").mockImplementation(locked), vi.spyOn(decisions, "reopenQuestion").mockImplementation(locked)];
    expect(await answer(item.id, "keep_out")).toBe("/dashboard?decision=not_finished");
    for (const spy of spies) spy.mockRestore();
    expect(getSessionById(id)!.integrationState).toMatchObject({ status: "awaiting_review", heldTree: "t-1" });
    const reopened = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id);
    expect(reopened()).toEqual([]);
    resumeIntegrations();
    expect(reopened()).toHaveLength(1);
    resumeIntegrations();
    expect(reopened()).toHaveLength(1);
    const html = await shown("not_finished");
    expect(html).not.toContain("See the logs");
  });

  it("does not ask again about an answer that was carried out in another way, nor about an open question", () => {
    const { item } = heldQuestion();
    resumeIntegrations();
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id)).toEqual([]);
    answerDecisionItem(item.id, { optionId: "keep_out", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    setDecisionOutcome(item.id, "The work could not be sent back; see the project's attention list.");
    resumeIntegrations();
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id)).toEqual([]);
  });

  it("does not ask again about a send-back whose no is in force but whose hand-back failed: the work stays out, said once", () => {
    const { id, item } = heldQuestion();
    answerDecisionItem(item.id, { optionId: "send_back", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    setDecisionOutcome(item.id, "The answer was recorded, but continuing failed. See the logs.");
    patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, personMustAccept: true, reacceptanceRequired: true } });
    expect(reviewWaitsAgain(getAttentionItem(item.id)!)).toBe(false);
    const title = `The work of ${id} stays kept out: it could not be sent back`;
    const told = () => listAttentionItems({ projectIds: [PROJECT] }).filter((notice) => notice.title === title);
    resumeIntegrations();
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id)).toEqual([]);
    expect(told()).toHaveLength(1);
    // Once, also after a person closed it.
    resolveAttentionItem(told()[0].id, "dismissed", "u-admin");
    resumeIntegrations();
    expect(told()).toHaveLength(1);
    expect(getSessionById(id)!.integrationState).toMatchObject({ status: "awaiting_review", reacceptanceRequired: true });
  });

  it("says that an answer was a send-back only when it was one: another answer that found an earlier send-back in force is told as such", () => {
    const { id, item } = heldQuestion();
    answerDecisionItem(item.id, { optionId: "allow", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    setDecisionOutcome(item.id, "The answer was recorded, but continuing failed. See the logs.");
    patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, personMustAccept: true, reacceptanceRequired: true } });
    resumeIntegrations();
    const titles = listAttentionItems({ projectIds: [PROJECT] }).map(({ title }) => title);
    expect(titles).not.toContain(`The work of ${id} stays kept out: it could not be sent back`);
    const notice = listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === `The work of ${id} stays kept out: an answer about it could not be carried out`);
    expect(notice).toHaveLength(1);
    expect(notice[0].detail).not.toMatch(/send it back/);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id)).toEqual([]);
  });

  it("does not ask again once the work no longer waits for that answer, and then promises nothing", async () => {
    const { id, item } = heldQuestion();
    const spies = [vi.spyOn(mainDoor, "markKeptNo").mockImplementation(locked), vi.spyOn(decisions, "reopenQuestion").mockImplementation(locked)];
    await answer(item.id, "keep_out");
    for (const spy of spies) spy.mockRestore();
    patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, status: "escalated", heldTree: undefined } });
    expect(reviewWaitsAgain(getAttentionItem(item.id)!)).toBe(false);
    resumeIntegrations();
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.reopens === item.id)).toEqual([]);
    const html = await shown("continue_failed");
    expect(alert(html, NOT_FINISHED)).toContain("border-danger");
    expect(html).not.toContain("It will ask you again");
    expect(html).not.toContain("See the logs");
  });
});

describe("the upgrade to 35", () => {
  /** A failed session with a release record, as before the reason was stored. */
  function old(fields: Partial<Session> = {}, record: { actor?: string; ruleId?: string; kind?: string; summary?: string; ref?: string } = {}) {
    const id = errored();
    patchSession(id, { closedReason: fields.closedReason });
    // errored() queues a reflection; a released plan never had one.
    if (!("reflectionStatus" in fields)) clearReflection(id);
    else updateSessionReflectionStatus(id, fields.reflectionStatus!);
    recordAutopilotEvent({
      projectId: PROJECT,
      actor: record.actor ?? "u-admin",
      ruleId: (record.ruleId ?? "plan_approval") as never,
      kind: (record.kind ?? "recorded") as never,
      summary: record.summary ?? `Closed ${id}; its tasks went back to the queue`,
      outcome: "o",
      refs: { sessionId: record.ref ?? id }
    });
    return id;
  }
  const clearReflection = (id: string) => void patchSession(id, { reflectionStatus: undefined } as never);
  const upgrade = () => {
    writeMetadataValue("data_schema_version", "34");
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  };

  it("labels a released plan a person rejected, once, without touching updatedAt", () => {
    const id = old();
    const before = getSessionById(id)!;
    upgrade();
    expect(getSessionById(id)).toEqual({ ...before, endReason: "rejected" });
    upgrade();
    expect(getSessionById(id)).toEqual({ ...before, endReason: "rejected" });
  });

  it.each([
    ["the autopilot's send-back", {}, { actor: "autopilot" }],
    ["another rule", {}, { ruleId: "escalation" }],
    ["another kind", {}, { kind: "automatic" }],
    ["another summary", {}, { summary: "Closed s-1: it made way for more urgent work" }],
    ["another session's record", {}, { ref: "s-1" }],
    ["a closed plan", { closedReason: "gave_way" }, {}],
    ["a reflected session", { reflectionStatus: "completed" }, {}]
  ] as const)("skips %s", (_name, fields, record) => {
    const id = old(fields, record);
    upgrade();
    expect(getSessionById(id)?.endReason).toBeUndefined();
  });

  it("skips a session that is not failed or already has a reason", () => {
    const running = old();
    transitionSessionStatus(running, "executing");
    const had = old();
    recordSessionEnd(had, "stopped");
    upgrade();
    expect(getSessionById(running)?.endReason).toBeUndefined();
    expect(getSessionById(had)?.endReason).toBe("stopped");
  });

  it("runs on an empty database", () => {
    getDb().prepare("DELETE FROM records").run();
    getDb().prepare("DELETE FROM metadata WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  });
});
