/** A plan the app closed reads "Closed", offers nothing to restart it, and is not a failure. Also the blocker's name. */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get(name: string) {
      const value = cookieStore.get(name);
      return value ? { name, value } : undefined;
    },
    set(name: string, value: string) {
      cookieStore.set(name, value);
    },
    delete(name: string) {
      cookieStore.delete(name);
    }
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("@/app/components/claude-chat", () => ({ ClaudeChat: () => <div>LIVE-CHAT</div> }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
const logged = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  const record = (...args: unknown[]) => void logged.push(JSON.stringify(args));
  const fake: Record<string, unknown> = { debug: record, info: record, warn: record, error: record };
  fake.withRequestContext = () => fake;
  return { ...actual, getLogger: () => fake };
});

// Lets a test act while the stream route prepares a start.
const during = vi.hoisted(() => ({ auth: undefined as undefined | (() => void), heldAtStart: undefined as boolean | undefined }));
vi.mock("@/lib/claude/auth-resolver", async (original) => ({
  ...(await original<typeof import("@/lib/claude/auth-resolver")>()),
  resolveClaudeRuntimeAuth: vi.fn(async () => {
    during.auth?.();
    return { mode: "cli_login" as const, env: {}, info: { mode: "cli_login" as const } };
  })
}));

vi.mock("@/lib/plan-drift", async (original) => {
  const actual = await original<typeof import("@/lib/plan-drift")>();
  return { ...actual, detectPlanDrift: vi.fn(actual.detectPlanDrift) };
});

// The conversation start itself: records whether the session's slot is held while it runs.
vi.mock("@/lib/agent-host/session-link", async (original) => ({
  ...(await original<typeof import("@/lib/agent-host/session-link")>()),
  HostSessionLink: class {
    constructor(private input: { appSessionId: string }) {}
    on() {}
    off() {}
    destroy() {}
    async attachOrStart() {
      during.heldAtStart = isSlotReserved(this.input.appSessionId);
      throw new Error("no host in this test");
    }
  }
}));

import DashboardPage from "@/app/(workspace)/dashboard/page";
import ImprovementPipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import { retryReflectionAction, setStatusAction } from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/actions";
import NewSessionPage from "@/app/(workspace)/projects/[projectId]/sessions/new/page";
import ProjectSessionsPage from "@/app/(workspace)/projects/[projectId]/sessions/page";
import { answerDecisionAction } from "@/app/(workspace)/autonomy/actions";
import { POST as postMessage } from "@/app/api/claude/message/route";
import { GET as openStream } from "@/app/api/claude/stream/route";
import { DecisionPanel } from "@/components/decision-panel";
import { ParallelSessionsPanel } from "@/components/parallel-sessions-panel";
import { SessionStatusBadge } from "@/components/status-badge";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { RELEASE_UNCHANGED_OUTCOME } from "@/lib/autonomy/continuations";
import { requestDecision } from "@/lib/autonomy/decisions";
import { describeRule } from "@/lib/autonomy/labels";
import { upsertRuntimeSessionByComposite, updateRuntimeSession } from "@/lib/claude/runtime-session-repo";
import { runDataUpgrades, getDataSchemaVersionForTests, CURRENT_DATA_SCHEMA_VERSION, createImprovementTaskFromPlaybook, createSession, getSessionById, patchImprovementTask, patchSession, setSessionPlan, transitionSessionStatus, updateSessionReflectionStatus, writeMetadataValue } from "@/lib/mock-db";
import { buildParallelSummary } from "@/lib/parallel/summary";
import { collectSessions } from "@/lib/playbooks/collectors/sessions";
import { isSlotReserved } from "@/lib/parallel/capacity";
import { detectPlanDrift } from "@/lib/plan-drift";
import { computeSessionSuccessRate } from "@/lib/session-metrics";
import { CLOSED_SENTENCES } from "@/lib/session-status";
import { acceptance, approval, checks, develop } from "@/lib/workflows/steps/delivery";
import type { Session } from "@/lib/types";
import { PROJECT } from "./autonomy-helpers";

const params = Promise.resolve({ projectId: PROJECT });
const query = (value: Record<string, string> = {}) => Promise.resolve(value);

function closedSession(reason: NonNullable<Session["closedReason"]> = "gave_way") {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Closed plan" });
  setSessionPlan(session.id, "Steps:\n1. Work");
  transitionSessionStatus(session.id, "failed", { errorSummary: "x", skipReflection: true });
  patchSession(session.id, { closedReason: reason });
  return session.id;
}

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  // The digest keeps the query string, which the logged outcome leaves out.
  return (error as { digest?: string } | undefined)?.digest?.split(";")[2] ?? String(controlFlowOutcome(error)?.redirectTo);
}

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
};

const page = async (sessionId: string) => renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId: PROJECT, sessionId }) }));

beforeEach(async () => {
  cookieStore.clear();
  logged.length = 0;
  expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
});

describe("a closed plan's session page", () => {
  it.each(["gave_way", "split"] as const)("says why (%s) in a neutral panel and offers no way to restart or mark it", async (reason) => {
    const html = await page(closedSession(reason));
    expect(html).toContain(CLOSED_SENTENCES[reason]);
    expect(html).toContain(">Closed</span>");
    for (const gone of ["Retry Session", "Session Failed", "LIVE-CHAT", "Mark Completed", "Mark Failed", "Session Summary", "Reflection", "Plan Approval"]) {
      expect(html).not.toContain(gone);
    }
  });

  it("keeps those controls for an ordinary failed session", async () => {
    const id = closedSession();
    patchSession(id, { closedReason: undefined });
    const html = await page(id);
    for (const there of ["Retry Session", "LIVE-CHAT", "Mark Failed", "Session Summary"]) expect(html).toContain(there);
  });

  it("is muted, not the failure style", () => {
    const badge = renderToStaticMarkup(<SessionStatusBadge status="failed" closedReason="split" />);
    expect(badge).toContain("text-muted");
    expect(badge).not.toContain("danger");
  });
});

describe("restart refusals", () => {
  it("refuses a status change from the session page at the action itself", async () => {
    const id = closedSession();
    await redirectOf(setStatusAction(form({ projectId: PROJECT, sessionId: id, status: "executing" })));
    expect(logged.join()).toContain("closed_plan");
    expect(getSessionById(id)!.status).toBe("failed");
  });

  it("refuses to run a reflection again", async () => {
    const id = closedSession();
    updateSessionReflectionStatus(id, "failed", "boom");
    await redirectOf(retryReflectionAction(form({ projectId: PROJECT, sessionId: id })));
    expect(getSessionById(id)!.reflectionStatus).toBe("failed");
  });

  it("refuses to open a conversation stream", async () => {
    const id = closedSession();
    const response = await openStream(new Request(`http://localhost/api/claude/stream?projectId=${PROJECT}&sessionId=${id}&tabId=t`));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "session_closed" });
  });

  it("refuses a stream when the plan is closed while it is being prepared", async () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Waiting plan" });
    setSessionPlan(session.id, "Steps");
    during.auth = () => patchSession(session.id, { closedReason: "gave_way" });
    const response = await openStream(new Request(`http://localhost/api/claude/stream?projectId=${PROJECT}&sessionId=${session.id}&tabId=t`));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "session_closed" });
  });

  it("holds a waiting plan's slot while its conversation starts, so it is not released underneath", async () => {
    during.auth = undefined;
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Waiting plan" });
    setSessionPlan(session.id, "Steps");
    const response = await openStream(new Request(`http://localhost/api/claude/stream?projectId=${PROJECT}&sessionId=${session.id}&tabId=t`));
    await response.text();
    expect(during.heldAtStart).toBe(true);
    expect(isSlotReserved(session.id)).toBe(false);
  });

  it("gives the slot back when a later step of the start throws", async () => {
    during.auth = undefined;
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Waiting plan" });
    setSessionPlan(session.id, "Steps");
    vi.mocked(detectPlanDrift).mockImplementationOnce(() => {
      expect(isSlotReserved(session.id)).toBe(true);
      throw new Error("drift check failed");
    });
    await expect(openStream(new Request(`http://localhost/api/claude/stream?projectId=${PROJECT}&sessionId=${session.id}&tabId=t`))).rejects.toThrow("drift check failed");
    expect(isSlotReserved(session.id)).toBe(false);
  });

  it("refuses a message to a conversation left from before", async () => {
    const id = closedSession();
    upsertRuntimeSessionByComposite({ runtimeSessionId: "rt-closed", userId: "u-admin", projectId: PROJECT, appSessionId: id, tabId: "t", cwd: "/tmp", snapshotDir: "/tmp", status: "active", started: true });
    updateRuntimeSession("rt-closed", { hostOwned: true, hostState: "running" });
    const response = await postMessage(new Request("http://localhost/api/claude/message", { method: "POST", body: JSON.stringify({ runtimeSessionId: "rt-closed", action: "message", text: "go" }) }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "session_closed" });
  });

  it("counts closed sessions apart in what the playbooks read", () => {
    closedSession();
    const text = collectSessions({ project: { id: PROJECT }, playbook: { windowHours: 24 }, now: new Date() } as never);
    expect(text).toContain("closed_without_work=1");
  });

  it("says why from every later delivery step", async () => {
    const id = closedSession("split");
    const context = { run: { subject: { sessionId: id }, states: {} }, state: {}, bag: {}, deps: {} } as never;
    for (const step of [approval, develop, checks, acceptance]) {
      expect(await step(context)).toMatchObject({ outcome: "failed", summary: CLOSED_SENTENCES.split });
    }
  });
});

describe("a closed plan is not a failure", () => {
  it("is left out of the success rate and the Failed filter, and listed under Closed", async () => {
    const id = closedSession();
    expect(computeSessionSuccessRate([{ status: "completed" }, { status: "failed", closedReason: "split" }])).toBe(100);
    const list = async (status: string) => renderToStaticMarkup(await ProjectSessionsPage({ params, searchParams: query({ status }) }));
    const link = `/sessions/${id}"`;
    expect(await list("failed")).not.toContain(link);
    expect(await list("closed")).toContain(link);
    expect(await list("all")).toContain(link);
  });

  it("does not change the project's success rate, and reads Closed in recent and linkable sessions", async () => {
    const rate = async () => renderToStaticMarkup(await ProjectOverviewPage({ params, searchParams: query() })).match(/Success Rate[\s\S]{0,200}?>(\d+%|—)</)?.[1];
    const before = await rate();
    expect(before).toBeDefined();
    closedSession();
    expect(await rate()).toBe(before);
    expect(renderToStaticMarkup(await ProjectOverviewPage({ params, searchParams: query() }))).toContain("• Closed •");
    expect(renderToStaticMarkup(await NewSessionPage({ params, searchParams: query() }))).toContain("(Closed)");
  });
});

describe("the waiting list names what holds a batch back", () => {
  const render = (sessionId: string) => {
    writeMetadataValue(
      `dispatch_waiting:${PROJECT}`,
      JSON.stringify([{ taskIds: ["it-1"], title: "Urgent", areas: ["lib/a"], reason: "Changes lib/a, like \"a batch\", which is being planned.", ...(sessionId ? { blocker: { sessionId, lead: "Changes lib/a, like" } } : {}) }])
    );
    return renderToStaticMarkup(<ParallelSessionsPanel projectId={PROJECT} summary={buildParallelSummary(PROJECT)} />);
  };
  const planned = () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Improvement: the holder" });
    setSessionPlan(session.id, "Steps");
    return session.id;
  };

  it("links the title and says whether it has started", () => {
    const id = planned();
    expect(render(id)).toContain(`/sessions/${id}"`);
    expect(render(id)).toContain("which has not started yet");
    transitionSessionStatus(id, "executing");
    expect(render(id)).toContain("which is in progress");
    transitionSessionStatus(id, "completed");
    expect(render(id)).toContain("which has since ended");
  });

  it("gives a batch being planned no link, and says when the blocker is gone", () => {
    expect(render("")).toContain("which is being planned.");
    expect(render("s-999999")).toContain("s-999999, which no longer exists");
  });
});

describe("the pipeline's note", () => {
  it("shows only while the task is waiting in the queue", async () => {
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "u-1", title: "Requeued task", detail: "d", recommendation: "Change lib/a.ts" })!;
    patchImprovementTask(task.id, { requeuedAfter: "gave_way" });
    const render = async () => renderToStaticMarkup(await ImprovementPipelinePage({ searchParams: query({ taskId: task.id }) }));
    expect(await render()).toContain("Waiting again: its plan made way for more urgent work.");
    patchImprovementTask(task.id, { dispatchState: "planning" });
    expect(await render()).not.toContain("Waiting again");
    patchImprovementTask(task.id, { dispatchState: undefined, status: "testing", dispatchSessionId: "s-1" });
    expect(await render()).not.toContain("Waiting again");
  });
});

describe("the give-way question", () => {
  function question() {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "x" });
    return requestDecision({
      projectId: PROJECT,
      dedupeKey: `release:${session.id}:0`,
      title: "Let it give way?",
      question: "Should it give way?",
      context: "c",
      options: [
        { id: "release", label: "Close Plan and Requeue", description: "d" },
        { id: "keep", label: "Keep Waiting", description: "d" }
      ],
      ruleId: "give_way",
      action: { type: "release_plan", sessionId: session.id }
    }).item;
  }

  it("shows the closing button in the danger style, never primary", () => {
    const html = renderToStaticMarkup(<DecisionPanel items={[question()]} projectNames={new Map()} />);
    const release = html.match(/<button[^>]*>Close Plan and Requeue</)![0];
    expect(release).toContain("border-danger");
    expect(release).not.toContain("rf-button-primary");
    expect(html).toContain(describeRule("give_way"));
  });

  it("warns, without thanks, when the answer changed nothing", async () => {
    const item = question();
    const target = await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "release" })));
    expect(target).toBe("/dashboard?decision=unchanged");
    const html = renderToStaticMarkup(await DashboardPage({ searchParams: query({ decision: "unchanged" }) }));
    expect(html).toContain(RELEASE_UNCHANGED_OUTCOME);
    expect(html).toContain("border-warning bg-warning/10");
    expect(html).not.toContain("Thanks. Your answer was recorded");
  });
});

describe("data upgrade", () => {
  it("moves a version 28 database forward, and is safe to run again", () => {
    writeMetadataValue("data_schema_version", "28");
    runDataUpgrades();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  });
});
