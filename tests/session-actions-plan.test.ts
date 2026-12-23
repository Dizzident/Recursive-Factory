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
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/plan-checkout", () => ({ preparePlanCheckout: vi.fn() }));
vi.mock("@/lib/playbooks/plan-owners", async (original) => ({ ...(await original<object>()), consultPlanOwners: vi.fn(async () => ({ advice: "", unavailable: [] })) }));
vi.mock("@/lib/claude/session-plan", async (original) => ({ ...(await original<object>()), generateSessionPlan: vi.fn() }));

import { proposePlanAction, setStatusAction } from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { releaseRejectedSession } from "@/lib/autonomy/dispatcher";
import { loginWithInternalOAuth } from "@/lib/auth";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import { preparePlanCheckout } from "@/lib/plan-checkout";
import { consultPlanOwners } from "@/lib/playbooks/plan-owners";
import { createSession, getSessionById, hasProjectAccess, listAutopilotAudit, patchSession, setSessionPlan } from "@/lib/mock-db";
import { PROJECT } from "./autonomy-helpers";

async function signInAs(account: "admin" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

async function redirectOf(action: (data: FormData) => Promise<void>, fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  const error = await action(data).then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  return (error as { digest?: string } | undefined)?.digest ?? String(controlFlowOutcome(error)?.redirectTo);
}

function dispatchedSession(projectId: string) {
  const session = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Improve" });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  patchSession(session.id, { dispatchedTaskIds: ["it-1"] });
  return session.id;
}

beforeEach(() => cookieStore.clear());

describe("rejecting a dispatched plan from the session page", () => {
  it("records who rejected it", async () => {
    const id = dispatchedSession(PROJECT);
    await signInAs("admin");
    await redirectOf(setStatusAction, { projectId: PROJECT, sessionId: id, status: "refining" });
    expect(getSessionById(id)?.status).toBe("failed");
    expect(listAutopilotAudit(PROJECT)).toEqual(expect.arrayContaining([expect.objectContaining({ actor: "u-admin", summary: expect.stringContaining(`Closed ${id}`) })]));
  });

  it("leaves a manually started session on the ordinary path: back to refining, not closed", async () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Mine" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    await signInAs("admin");
    await redirectOf(setStatusAction, { projectId: PROJECT, sessionId: session.id, status: "refining" });
    expect(getSessionById(session.id)?.status).toBe("refining");
    expect(releaseRejectedSession(session.id, "u-admin")).toBe(false);
  });

  it("does not release another project's session through a project the user belongs to", async () => {
    const id = dispatchedSession("p-not-a-member");
    await signInAs("dev");
    expect(hasProjectAccess("u-standard", PROJECT)).toBe(true);
    expect(await redirectOf(setStatusAction, { projectId: PROJECT, sessionId: id, status: "refining" })).toContain("404");
    expect(getSessionById(id)?.status).toBe("approved");
  });

  it("cannot be reached by someone who is not a member of the project", async () => {
    const elsewhere = "p-not-a-member";
    const id = dispatchedSession(elsewhere);
    await signInAs("dev");
    expect(hasProjectAccess("u-standard", elsewhere)).toBe(false);
    expect(await redirectOf(setStatusAction, { projectId: elsewhere, sessionId: id, status: "refining" })).toContain("project_access_denied");
    expect(getSessionById(id)?.status).toBe("approved");
    expect(listAutopilotAudit(elsewhere)).toHaveLength(0);
  });
});

describe("proposing a plan", () => {
  const release = vi.fn();
  const checkout = { ok: true as const, cwd: "/tmp/plan", baseBranch: "main", release };

  async function propose() {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Plan me" });
    await signInAs("admin");
    await redirectOf(proposePlanAction, { projectId: PROJECT, sessionId: session.id });
    await waitForBackgroundJobsForTests();
    expect(getSessionById(session.id)?.status).toBe("refining");
    return getSessionById(session.id)?.planJob;
  }

  beforeEach(() => {
    release.mockClear();
    vi.mocked(generateSessionPlan).mockReset();
    vi.mocked(preparePlanCheckout).mockReset();
  });

  it("shows the usual plan error when preparing the code throws", async () => {
    vi.mocked(preparePlanCheckout).mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(await propose()).toMatchObject({ state: "failed", error: "Plan generation failed unexpectedly." });
    expect(generateSessionPlan).not.toHaveBeenCalled();
  });

  it("shows the reason when the code cannot be prepared, without planning", async () => {
    vi.mocked(preparePlanCheckout).mockReturnValue({ ok: false, reason: "No code to read." });
    expect(await propose()).toMatchObject({ state: "failed", error: "No code to read." });
    expect(generateSessionPlan).not.toHaveBeenCalled();
  });

  it("gives the planner the owners' advice and names an owner that could not be consulted in the plan", async () => {
    vi.mocked(preparePlanCheckout).mockReturnValue(checkout);
    vi.mocked(consultPlanOwners).mockResolvedValueOnce({ advice: "Keep it small.", unavailable: [{ ownerId: "o", ownerName: "Security", why: "failed" }] });
    vi.mocked(generateSessionPlan).mockResolvedValue({
      ok: true,
      planCommit: "d".repeat(40),
      planText: "Steps:\n1. Do it",
      summary: { createRepos: 0, modifyFiles: 1, runTests: 1 },
      plan: { summary: "", steps: ["Do it"], newRepositories: [], filesToModify: 1, changedPaths: [], testSuites: 1, assumptions: [] }
    });
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Plan me" });
    await signInAs("admin");
    await redirectOf(proposePlanAction, { projectId: PROJECT, sessionId: session.id });
    await waitForBackgroundJobsForTests();
    expect(consultPlanOwners).toHaveBeenLastCalledWith({ projectId: PROJECT, brief: "Plan me", asker: "planner", sessionId: session.id, deadline: expect.any(Number) }, { repoRoot: checkout.cwd });
    expect(generateSessionPlan).toHaveBeenLastCalledWith(expect.objectContaining({ ownerAdvice: "Keep it small." }));
    expect(getSessionById(session.id)?.planCommit).toBe("d".repeat(40));
    expect(getSessionById(session.id)?.plan).toContain("Note: Security could not be consulted before planning (its run failed).");
  });

  it("passes the saved earlier-work note to a member's replan, and nothing to a non-member", async () => {
    vi.mocked(preparePlanCheckout).mockReturnValue(checkout);
    vi.mocked(generateSessionPlan).mockResolvedValue({ ok: false, reason: "No.", authUnavailable: false });
    const priorWork = [{ taskId: "it-2", ref: "task it-1", excerpt: "Done before" }];
    const withNote = (projectId: string) => {
      const session = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Plan me" });
      patchSession(session.id, { priorWork });
      return { projectId, sessionId: session.id };
    };

    await signInAs("dev");
    expect(await redirectOf(proposePlanAction, withNote("p-not-a-member"))).toContain("project_access_denied");
    expect(generateSessionPlan).not.toHaveBeenCalled();

    await redirectOf(proposePlanAction, withNote(PROJECT));
    await waitForBackgroundJobsForTests();
    expect(generateSessionPlan).toHaveBeenCalledWith(expect.objectContaining({ priorWork }));
  });

  it("releases the checkout when planning fails or throws", async () => {
    vi.mocked(preparePlanCheckout).mockReturnValue(checkout);
    vi.mocked(generateSessionPlan).mockRejectedValue(new Error("boom"));
    await propose();
    vi.mocked(generateSessionPlan).mockResolvedValue({ ok: false, reason: "No.", authUnavailable: false });
    await propose();
    expect(release).toHaveBeenCalledTimes(2);
  });
});
