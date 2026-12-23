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

vi.mock("@/lib/claude/session-plan", () => ({
  generateSessionPlan: vi.fn(async () => ({
    ok: true,
    plan: { summary: "", steps: ["Do it"], newRepositories: [], filesToModify: 1, testSuites: 1, assumptions: [] },
    planText: "Steps:\n1. Do it",
    summary: { createRepos: 0, modifyFiles: 1, runTests: 1 }
  }))
}));

vi.mock("@/lib/claude/investigation", () => ({
  scheduleInvestigation: vi.fn(() => true)
}));

vi.mock("@/lib/claude/session-reflection", () => ({
  scheduleSessionReflection: vi.fn(() => true)
}));

vi.mock("@/lib/mock-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mock-db")>();
  return {
    ...actual,
    initializeProjectWithGithub: vi.fn(async () => ({ ok: true, value: { id: "p-new" } }))
  };
});

import { deactivateUserAction, drainAgentHostAction, editUserRoleAction, inviteUserAction, resumeAgentHostAction, saveSettingsAction } from "@/app/(workspace)/admin/actions";
import { createAgentAction, runTestSuiteAction } from "@/app/(workspace)/agents/actions";
import { answerDecisionAction } from "@/app/(workspace)/autonomy/actions";
import { updateTaskStatusAction } from "@/app/(workspace)/improvement-pipeline/actions";
import { startInvestigationAction } from "@/app/(workspace)/investigations/actions";
import { createProjectAction, saveGithubSettingsAction } from "@/app/(workspace)/projects/actions";
import { updateProjectSettingsAction } from "@/app/(workspace)/projects/[projectId]/actions";
import {
  proposePlanAction,
  retryReflectionAction,
  setStatusAction
} from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/actions";
import { startSessionAction } from "@/app/(workspace)/projects/[projectId]/sessions/new/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { canAnswerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { scheduleInvestigation } from "@/lib/claude/investigation";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import { scheduleSessionReflection } from "@/lib/claude/session-reflection";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  getAttentionItem,
  getImprovementTask,
  patchImprovementTask,
  getGithubAppSettingsSummary,
  getProjectSettings,
  getSessionById,
  getSystemSettings,
  initializeProjectWithGithub,
  listInvestigations,
  listAgents,
  listImprovementTasks,
  listUsers,
  setSessionPlan,
  transitionSessionStatus,
  updateSessionReflectionStatus
} from "@/lib/mock-db";

type Account = "admin" | "power" | "dev";

async function signInAs(account: Account) {
  cookieStore.clear();
  const user = await loginWithInternalOAuth(account, account);
  expect(user).toBeTruthy();
  return user!;
}

function form(fields: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      data.append(key, entry);
    }
  }
  return data;
}

/** Asserts the action ended in a Next.js redirect to a path starting with `pathPrefix`. */
async function expectRedirect(promise: Promise<unknown>, pathPrefix: string) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  const outcome = controlFlowOutcome(error);
  expect(outcome, `expected a redirect to ${pathPrefix}, got ${String(error)}`).toBeDefined();
  expect(outcome?.redirectTo?.startsWith(pathPrefix), `redirected to ${outcome?.redirectTo}`).toBe(true);
}

function roleOf(userId: string) {
  return listUsers().find((user) => user.id === userId)?.role;
}

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  vi.mocked(generateSessionPlan).mockClear();
  vi.mocked(initializeProjectWithGithub).mockClear();
  vi.mocked(scheduleInvestigation).mockClear();
  vi.mocked(scheduleSessionReflection).mockClear();
});

describe("controlFlowOutcome", () => {
  it("reads redirect targets and statuses from Next.js digests", () => {
    expect(controlFlowOutcome({ digest: "NEXT_REDIRECT;replace;/login?next=%2F;307;" })).toEqual({ status: 307, redirectTo: "/login" });
    expect(controlFlowOutcome({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" })).toEqual({ status: 404 });
    expect(controlFlowOutcome(new Error("boom"))).toBeUndefined();
  });
});

describe("admin actions", () => {
  it("send signed-out callers to login without changing roles", async () => {
    await expectRedirect(editUserRoleAction(form({ userId: "u-standard", role: "admin" })), "/login");
    expect(roleOf("u-standard")).toBe("standard");
  });

  it("reject standard and power users", async () => {
    for (const account of ["dev", "power"] as const) {
      await signInAs(account);
      await expectRedirect(editUserRoleAction(form({ userId: "u-standard", role: "admin" })), "/dashboard");
      await expectRedirect(deactivateUserAction(form({ userId: "u-admin" })), "/dashboard");
      await expectRedirect(inviteUserAction(form({ email: "new@example.com", role: "admin" })), "/dashboard");
    }
    expect(roleOf("u-standard")).toBe("standard");
    expect(listUsers().find((user) => user.id === "u-admin")?.active).toBe(true);
    expect(listUsers().some((user) => user.email === "new@example.com")).toBe(false);
  });

  it("keep the agent host update (pause every conversation) to admins", async () => {
    await expectRedirect(drainAgentHostAction(), "/login");
    await expectRedirect(resumeAgentHostAction(), "/login");
    for (const account of ["dev", "power"] as const) {
      await signInAs(account);
      await expectRedirect(drainAgentHostAction(), "/dashboard");
      await expectRedirect(resumeAgentHostAction(), "/dashboard");
    }
  });

  it("let an admin start the update, and say so when the host cannot be reached", async () => {
    await signInAs("admin");
    await expectRedirect(drainAgentHostAction(), "/admin");
    await expectRedirect(resumeAgentHostAction(), "/admin");
  });

  it("block non-admins from changing system storage paths", async () => {
    const before = getSystemSettings().sourceCodeRoot;
    await signInAs("power");
    await expectRedirect(
      saveSettingsAction(
        form({
          defaultAiModel: "x",
          sourceCodeRoot: "/tmp/attacker",
          runtimeDataRoot: "/tmp/attacker",
          userHomeRoot: "/tmp/attacker",
          schedulerTimezone: "UTC",
          githubAppSettings: "x"
        })
      ),
      "/dashboard"
    );
    expect(getSystemSettings().sourceCodeRoot).toBe(before);
  });

  it("let admins change roles but reject unknown role values", async () => {
    await signInAs("admin");
    await expectRedirect(editUserRoleAction(form({ userId: "u-standard", role: "superuser" })), "/admin");
    expect(roleOf("u-standard")).toBe("standard");

    await expectRedirect(editUserRoleAction(form({ userId: "u-standard", role: "power_user" })), "/admin");
    expect(roleOf("u-standard")).toBe("power_user");
  });
});

describe("agent and improvement pipeline actions", () => {
  it("reject standard users", async () => {
    const agentCount = listAgents().length;
    await signInAs("dev");
    await expectRedirect(
      createAgentAction(form({ name: "Rogue", description: "x", systemPrompt: "x", tools: "Bash" })),
      "/dashboard"
    );
    await expectRedirect(runTestSuiteAction(form({ agentId: "a-fullstack" })), "/dashboard");
    expect(listAgents()).toHaveLength(agentCount);

    const task = listImprovementTasks("all")[0];
    await expectRedirect(updateTaskStatusAction(form({ taskId: task.id, status: "deployed" })), "/dashboard");
    expect(listImprovementTasks("all").find((candidate) => candidate.id === task.id)?.status).toBe(task.status);
  });

  it("reject unknown improvement task statuses", async () => {
    const task = listImprovementTasks("all")[0];
    await signInAs("power");
    await expectRedirect(updateTaskStatusAction(form({ taskId: task.id, status: "hacked" })), "/improvement-pipeline");
    expect(listImprovementTasks("all").find((candidate) => candidate.id === task.id)?.status).toBe(task.status);
  });
});

describe("improvement task status access", () => {
  const playbookTask = (projectId: string, title: string) =>
    createImprovementTaskFromPlaybook({ projectId, runId: "pr-access", title, detail: "why", recommendation: "change" })!;
  const statusOf = (id: string) => getImprovementTask(id);

  it("refuses a power user on another project's task, and a task with no project, changing nothing", async () => {
    const own = playbookTask("p-recursive-core", "Task of the member's project");
    const other = playbookTask("p-outside", "Task of another project");
    const orphan = playbookTask("", "Task of no project");
    await signInAs("power");

    await expectRedirect(updateTaskStatusAction(form({ taskId: other.id, status: "rejected" })), "/projects");
    expect(statusOf(other.id)).toEqual(other);
    await expectRedirect(updateTaskStatusAction(form({ taskId: orphan.id, status: "rejected" })), "/improvement-pipeline");
    expect(statusOf(orphan.id)).toEqual(orphan);
    await expectRedirect(updateTaskStatusAction(form({ taskId: own.id, status: "rejected" })), "/improvement-pipeline");
    expect(statusOf(own.id)?.status).toBe("rejected");
  });

  it("refuses to requeue a merged or closed task for a non-member, and requeues it for a member", async () => {
    for (const [link, projectId] of [["mergedIntoTaskId", "p-outside"], ["closedAsFixedByTaskId", "p-outside"]] as const) {
      const task = playbookTask(projectId, `Outside ${link}`);
      patchImprovementTask(task.id, { status: "rejected", [link]: "it-1" });
      await signInAs("power");
      await expectRedirect(updateTaskStatusAction(form({ taskId: task.id, status: "queued" })), "/projects");
      expect(statusOf(task.id)).toMatchObject({ status: "rejected", [link]: "it-1" });
    }
    for (const link of ["mergedIntoTaskId", "closedAsFixedByTaskId"] as const) {
      const task = playbookTask("p-recursive-core", `Inside ${link}`);
      patchImprovementTask(task.id, { status: "rejected", [link]: "it-1" });
      await signInAs("power");
      await expectRedirect(updateTaskStatusAction(form({ taskId: task.id, status: "queued" })), "/improvement-pipeline");
      expect(statusOf(task.id)).toMatchObject({ status: "queued", triageKept: true });
      expect(statusOf(task.id)?.[link]).toBeUndefined();
    }
  });

  it("refuses a non-member's answer to close_task before the decision or the task changes", async () => {
    const task = playbookTask("p-outside", "Possibly fixed");
    const fix = playbookTask("p-outside", "The fix");
    patchImprovementTask(task.id, { suspectedFixedByTaskId: fix.id });
    const { item } = requestDecision({
      projectId: "p-outside",
      dedupeKey: `close_task:${task.id}:${fix.id}`,
      title: "Already fixed?",
      question: "Close it?",
      context: "",
      options: [{ id: "close", label: "Close", description: "Close" }, { id: "keep", label: "Keep", description: "Keep" }],
      ruleId: "task_dispatch",
      action: { type: "close_task", taskId: task.id, fixedByTaskId: fix.id }
    });
    const user = await signInAs("power");

    expect(canAnswerDecision(user, item)).toBe(false);
    for (const optionId of ["close", "keep"]) {
      await expectRedirect(answerDecisionAction(form({ itemId: item.id, optionId })), "/dashboard");
    }
    expect(getAttentionItem(item.id)).toEqual(item);
    expect(statusOf(task.id)).toMatchObject({ status: "queued", suspectedFixedByTaskId: fix.id });
  });
});

describe("projects actions", () => {
  it("ignore a forged userRole when saving GitHub app credentials", async () => {
    const before = getGithubAppSettingsSummary();
    await signInAs("dev");
    await expectRedirect(
      saveGithubSettingsAction(
        form({
          userId: "u-admin",
          userRole: "admin",
          clientId: "attacker-client",
          clientSecret: "attacker-secret",
          callbackUrl: "https://attacker.example/callback"
        })
      ),
      "/projects"
    );
    expect(getGithubAppSettingsSummary()).toEqual(before);
  });

  it("create projects as the signed-in user, not a forged userId", async () => {
    await signInAs("dev");
    await expectRedirect(
      createProjectAction(form({ name: "P", description: "D", githubOrg: "org", grant: "on", userId: "u-admin" })),
      "/projects/p-new"
    );
    expect(vi.mocked(initializeProjectWithGithub)).toHaveBeenCalledWith(expect.objectContaining({ createdByUserId: "u-standard" }));
  });

  it("block project settings changes from non-members", async () => {
    const before = getProjectSettings("p-security-audit");
    await signInAs("dev");
    await expectRedirect(
      updateProjectSettingsAction(form({ projectId: "p-security-audit", apiKey: "stolen", docsSyncEnabled: "on" })),
      "/projects"
    );
    expect(getProjectSettings("p-security-audit")).toEqual(before);
  });
});

describe("session actions", () => {
  it("create sessions owned by the signed-in user and drop links to other projects", async () => {
    const foreignSession = createSession({
      projectId: "p-security-audit",
      userId: "u-admin",
      agentId: "a-fullstack",
      initialPrompt: "Secret work"
    });
    await signInAs("dev");

    let redirectTo = "";
    try {
      await startSessionAction(
        form({
          projectId: "p-recursive-core",
          userId: "u-admin",
          agentId: "a-fullstack",
          prompt: "Build it",
          linkedSessionIds: [foreignSession.id]
        })
      );
    } catch (error) {
      redirectTo = controlFlowOutcome(error)?.redirectTo ?? "";
    }

    const sessionId = redirectTo.match(/\/sessions\/([^/]+)$/)?.[1];
    expect(sessionId, `redirected to ${redirectTo}`).toBeTruthy();
    const created = getSessionById(decodeURIComponent(sessionId!));
    expect(created?.userId).toBe("u-standard");
    expect(created?.context?.linkedSessionIds).toEqual([]);
  });

  it("block non-members from starting sessions or proposing plans", async () => {
    const session = createSession({
      projectId: "p-security-audit",
      userId: "u-admin",
      agentId: "a-fullstack",
      initialPrompt: "Audit"
    });
    await signInAs("dev");

    await expectRedirect(
      startSessionAction(form({ projectId: "p-security-audit", agentId: "a-fullstack", prompt: "x" })),
      "/projects"
    );
    await expectRedirect(proposePlanAction(form({ projectId: "p-security-audit", sessionId: session.id, refinement: "x" })), "/projects");
    expect(vi.mocked(generateSessionPlan)).not.toHaveBeenCalled();
  });

  it("refuse to start execution without an approved plan", async () => {
    const session = createSession({
      projectId: "p-recursive-core",
      userId: "u-standard",
      agentId: "a-fullstack",
      initialPrompt: "Skip the plan"
    });
    await signInAs("dev");

    await expectRedirect(setStatusAction(form({ projectId: "p-recursive-core", sessionId: session.id, status: "executing" })), "/projects");
    expect(getSessionById(session.id)?.status).not.toBe("executing");

    setSessionPlan(session.id, "Steps:\n1. Do it");
    await expectRedirect(setStatusAction(form({ projectId: "p-recursive-core", sessionId: session.id, status: "executing" })), "/projects");
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("do not let a session id from another project be changed through this project", async () => {
    const foreign = createSession({
      projectId: "p-security-audit",
      userId: "u-admin",
      agentId: "a-fullstack",
      initialPrompt: "Other project"
    });
    setSessionPlan(foreign.id, "Steps:\n1. Do it");
    await signInAs("dev");

    const error = await setStatusAction(form({ projectId: "p-recursive-core", sessionId: foreign.id, status: "executing" })).catch(
      (caught: unknown) => caught
    );
    expect(controlFlowOutcome(error)?.status).toBe(404);
    expect(getSessionById(foreign.id)?.status).toBe("approved");
  });
});

describe("investigation and reflection actions", () => {
  it("only let project members start investigations, owned by the signed-in user", async () => {
    await signInAs("dev");
    await expectRedirect(
      startInvestigationAction(form({ projectId: "p-security-audit", query: "Find secrets", scope: "all_services" })),
      "/investigations"
    );
    expect(listInvestigations()).toHaveLength(0);
    expect(scheduleInvestigation).not.toHaveBeenCalled();

    await expectRedirect(
      startInvestigationAction(form({ projectId: "p-recursive-core", query: "Find TODOs", scope: "all_services", userId: "u-admin" })),
      "/investigations"
    );
    const [created] = listInvestigations();
    expect(created).toMatchObject({ projectId: "p-recursive-core", userId: "u-standard", scope: "all_services", status: "running" });
    expect(scheduleInvestigation).toHaveBeenCalledWith(created.id);
  });

  it("only retry failed reflections, and only for project members", async () => {
    const session = createSession({ projectId: "p-security-audit", userId: "u-admin", agentId: "a-fullstack", initialPrompt: "x" });
    setSessionPlan(session.id, "1. Do it");
    transitionSessionStatus(session.id, "completed");
    updateSessionReflectionStatus(session.id, "failed", "Not signed in");

    await signInAs("dev");
    await expectRedirect(retryReflectionAction(form({ projectId: "p-security-audit", sessionId: session.id })), "/projects");
    expect(scheduleSessionReflection).not.toHaveBeenCalled();
    expect(getSessionById(session.id)?.reflectionRequestedByPerson).toBeUndefined();

    await signInAs("admin");
    await expectRedirect(retryReflectionAction(form({ projectId: "p-security-audit", sessionId: session.id })), "/projects");
    expect(getSessionById(session.id)?.reflectionStatus).toBe("pending");
    expect(scheduleSessionReflection).toHaveBeenCalledWith(session.id);
    expect(getSessionById(session.id)?.reflectionRequestedByPerson).toBe(true);

    vi.mocked(scheduleSessionReflection).mockClear();
    await expectRedirect(retryReflectionAction(form({ projectId: "p-security-audit", sessionId: session.id })), "/projects");
    expect(scheduleSessionReflection).not.toHaveBeenCalled();
  });
});
