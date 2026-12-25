/** Manual plan proposals as background jobs: queueing, rechecks, the consult time limit, recovery and overlap. */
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
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => "AUTO-REFRESH" }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => `[${href}] ${String(children)}` }));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/plan-checkout", () => ({ preparePlanCheckout: vi.fn() }));
vi.mock("@/lib/playbooks/plan-owners", async (original) => ({ ...(await original<object>()), consultPlanOwners: vi.fn(async () => ({ advice: "", unavailable: [] })) }));
vi.mock("@/lib/claude/session-plan", async (original) => ({ ...(await original<object>()), generateSessionPlan: vi.fn() }));

import { proposePlanAction } from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/actions";
import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { enqueueBackgroundJob, setBackgroundJobCapsProvider, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import type { SessionPlanResult } from "@/lib/claude/session-plan";
import { getDb } from "@/lib/db/connection";
import { createSession, deactivateUser, getSessionById, patchSession, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { preparePlanCheckout } from "@/lib/plan-checkout";
import { failInterruptedPlanJobs, INTERRUPTED_PLAN_JOB, PLAN_CONSULT_LIMIT_MS, queuePlanJob } from "@/lib/plan-job";
import { consultPlanOwners } from "@/lib/playbooks/plan-owners";
import { PROJECT } from "./autonomy-helpers";

const release = vi.fn();
const planned: SessionPlanResult = {
  ok: true,
  planCommit: "d".repeat(40),
  planText: "Steps:\n1. Do it",
  summary: { createRepos: 0, modifyFiles: 1, runTests: 1 },
  plan: { summary: "", steps: ["Do it"], newRepositories: [], filesToModify: 1, changedPaths: [], testSuites: 1, assumptions: [] }
};

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  release.mockClear();
  vi.mocked(consultPlanOwners).mockClear();
  vi.mocked(generateSessionPlan).mockReset().mockResolvedValue(planned);
  vi.mocked(preparePlanCheckout).mockReset().mockReturnValue({ ok: true, cwd: "/nowhere", baseBranch: "main", release });
});

const session = () => createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Plan me" }).id;
const queue = (sessionId: string, requesterId = "u-standard") => queuePlanJob({ sessionId, requesterId, refinement: "keep it small", requestId: "r" });
const job = (sessionId: string) => getSessionById(sessionId)?.planJob;

/** Fills the one plan slot until the returned function is called. */
function holdPlanLane(): () => void {
  setBackgroundJobCapsProvider(() => ({ general: 1, plan: 1 }));
  let free!: () => void;
  enqueueBackgroundJob("holder", () => new Promise<void>((resolve) => (free = resolve)), { projectId: "p-x", lane: "plan", priority: 100 });
  return () => free();
}

async function page(sessionId: string) {
  return renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId: PROJECT, sessionId }) }));
}

async function submit(projectId: string, sessionId: string) {
  const data = new FormData();
  data.set("projectId", projectId);
  data.set("sessionId", sessionId);
  data.set("refinement", "keep it small");
  const error = await proposePlanAction(data).then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  return (error as { digest?: string } | undefined)?.digest ?? String(controlFlowOutcome(error)?.redirectTo);
}

describe("a manual plan job", () => {
  it("returns from the action at once, waits its turn behind a full plan lane and ignores a second request", async () => {
    const free = holdPlanLane();
    const id = session();
    expect(await loginWithInternalOAuth("dev", "dev")).toBeTruthy();
    await submit(PROJECT, id);
    expect(job(id)).toMatchObject({ state: "queued", requesterId: "u-standard", refinement: "keep it small" });
    expect(job(id)?.startedAt).toBeUndefined();
    expect(preparePlanCheckout).not.toHaveBeenCalled();
    const first = job(id)!.id;
    await submit(PROJECT, id);
    expect(queue(id)).toBe("duplicate");
    expect(job(id)?.id).toBe(first);

    const waiting = await page(id);
    expect(waiting).toContain("Waiting in the planning queue");
    expect(waiting).toContain("AUTO-REFRESH");
    expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>Propose Plan/);
    expect(waiting).toContain("keep it small</textarea>");

    free();
    await waitForBackgroundJobsForTests();
    expect(generateSessionPlan).toHaveBeenCalledTimes(1);
    // A new session stores no agent; the planner then takes the full stack sentence.
    expect(vi.mocked(generateSessionPlan).mock.calls[0]![0].agentId).toBeUndefined();
    expect(getSessionById(id)).toMatchObject({ status: "approved", refinement: "keep it small", planCommit: "d".repeat(40) });
    expect(job(id)).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("shows that it is generating, then a failure with the Claude sign-in link", async () => {
    let finish!: (result: SessionPlanResult) => void;
    vi.mocked(generateSessionPlan).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const id = session();
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    queue(id, "u-admin");
    await vi.waitFor(() => expect(generateSessionPlan).toHaveBeenCalled());
    expect(job(id)?.state).toBe("running");
    expect(await page(id)).toContain("Generating plan");

    finish({ ok: false, reason: "Claude is not logged in.", authUnavailable: true });
    await waitForBackgroundJobsForTests();
    expect(job(id)).toMatchObject({ state: "failed", error: "Claude is not logged in.", authUnavailable: true });
    const failed = await page(id);
    expect(failed).toContain("Claude is not logged in.");
    expect(failed).toContain(`/projects/${PROJECT}/claude-login`);
    expect(failed).not.toContain("AUTO-REFRESH");
    expect(failed).not.toMatch(/<button[^>]*disabled=""[^>]*>Propose Plan/);
    // A failed job does not block the next request.
    expect(queue(id)).toBe("queued");
  });

  it("starts the owners' time limit when the job starts, not when it is queued", async () => {
    const free = holdPlanLane();
    const id = session();
    queue(id);
    const queuedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const freedAt = Date.now();
    free();
    await waitForBackgroundJobsForTests();
    const deadline = vi.mocked(consultPlanOwners).mock.calls[0]![0].deadline!;
    expect(freedAt - queuedAt).toBeGreaterThanOrEqual(25);
    expect(deadline).toBeGreaterThanOrEqual(freedAt + PLAN_CONSULT_LIMIT_MS);
  });

  it("does not run or save for a requester who lost access", async () => {
    const free = holdPlanLane();
    const id = session();
    queue(id);
    getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND json_extract(json, '$.userId') = 'u-standard'").run();
    free();
    await waitForBackgroundJobsForTests();
    expect(generateSessionPlan).not.toHaveBeenCalled();
    expect(job(id)).toMatchObject({ state: "failed", error: expect.stringContaining("no longer has access") });
    expect(getSessionById(id)?.status).toBe("refining");
  });

  it("does not save when the requester is deactivated while the plan is written", async () => {
    vi.mocked(generateSessionPlan).mockImplementation(async () => {
      deactivateUser("u-standard");
      return planned;
    });
    const id = session();
    queue(id);
    await waitForBackgroundJobsForTests();
    expect(getSessionById(id)).toMatchObject({ status: "refining", plan: "" });
    expect(job(id)?.state).toBe("failed");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("does not save over a session that left planning while the plan was written", async () => {
    const id = session();
    vi.mocked(generateSessionPlan).mockImplementation(async () => {
      transitionSessionStatus(id, "failed", { errorSummary: "closed" });
      return planned;
    });
    queue(id);
    await waitForBackgroundJobsForTests();
    expect(getSessionById(id)?.status).toBe("failed");
    expect(getSessionById(id)?.plan).not.toContain("Do it");
    expect(job(id)).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("does not save when another job took over the session", async () => {
    const id = session();
    vi.mocked(generateSessionPlan).mockImplementation(async () => {
      patchSession(id, { planJob: { ...job(id)!, id: "another" } });
      return planned;
    });
    queue(id);
    await waitForBackgroundJobsForTests();
    expect(getSessionById(id)).toMatchObject({ status: "refining", plan: "" });
    expect(job(id)?.id).toBe("another");
  });

  it("is marked failed after a restart and is not run again", async () => {
    holdPlanLane();
    const [queued, running, done] = [session(), session(), session()];
    queue(queued);
    queue(running);
    patchSession(running, { planJob: { ...job(running)!, state: "running" } });
    setSessionPlan(done, "Steps:\n1. x");
    // Queued after the restart: left alone.
    expect(failInterruptedPlanJobs(new Date(Date.now() - 60_000).toISOString())).toBe(0);
    expect(failInterruptedPlanJobs(new Date(Date.now() + 1000).toISOString())).toBe(2);
    for (const id of [queued, running]) expect(job(id)).toMatchObject({ state: "failed", error: INTERRUPTED_PLAN_JOB });
    expect(generateSessionPlan).not.toHaveBeenCalled();
  });

  it("cannot be queued by someone outside the project", async () => {
    const id = createSession({ projectId: "p-security-audit", userId: "u-admin", initialPrompt: "Theirs" }).id;
    expect(await loginWithInternalOAuth("dev", "dev")).toBeTruthy();
    expect(await submit("p-security-audit", id)).toContain("project_access_denied");
    expect(await submit(PROJECT, id)).toContain("404");
    expect(job(id)).toBeUndefined();
  });
});
