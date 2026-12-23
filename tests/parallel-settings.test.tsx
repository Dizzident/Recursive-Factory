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
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { saveSettingsAction } from "@/app/(workspace)/admin/actions";
import { saveParallelSessionsAction } from "@/app/(workspace)/projects/[projectId]/autonomy/actions";
import {
  enqueueBackgroundJob,
  resetBackgroundJobsForTests,
  runInPlanLane,
  setBackgroundJobCapsProvider,
  waitForBackgroundJobsForTests
} from "@/lib/claude/background-jobs";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import {
  CURRENT_DATA_SCHEMA_VERSION,
  createProject,
  defaultMaxParallelSessionsFor,
  getProjectById,
  getProjectMaxParallelSessions,
  getSystemSettings,
  listAllProjects,
  listSessionsForProject as listSessionsFor,
  setProjectMaxParallelSessions,
  updateSystemSettings
} from "@/lib/mock-db";
import { ParallelSessionsPanel } from "@/components/parallel-sessions-panel";
import { buildParallelSummary } from "@/lib/parallel/summary";
import { createSession, patchSession, setSessionPlan, transitionSessionStatus, writeMetadataValue } from "@/lib/mock-db";
import { clampToGlobalCap, normalizeLimit, parseLimitInput } from "@/lib/parallel/limits";
import { effectiveSessionLimit } from "@/lib/parallel/capacity";

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  const outcome = controlFlowOutcome(error);
  expect(outcome, `expected a redirect, got ${String(error)}`).toBeDefined();
  return `${outcome!.redirectTo}`;
}

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
});

describe("limit validation", () => {
  it("normalizes to whole numbers between 1 and 32 and falls back otherwise", () => {
    expect(normalizeLimit(3, 2)).toBe(3);
    expect(normalizeLimit(0, 2)).toBe(1);
    expect(normalizeLimit(-4, 2)).toBe(1);
    expect(normalizeLimit(2.9, 2)).toBe(2);
    expect(normalizeLimit(500, 2)).toBe(32);
    expect(normalizeLimit("5", 2)).toBe(5);
    for (const bad of [undefined, null, "", "abc", NaN, Infinity, {}]) {
      expect(normalizeLimit(bad, 2)).toBe(2);
    }
  });

  it("parses form input strictly", () => {
    expect(parseLimitInput("3")).toBe(3);
    expect(parseLimitInput(" 12 ")).toBe(12);
    for (const bad of ["", "0", "-1", "1.5", "33", "1e2", "abc", "2 3", null, undefined]) {
      expect(parseLimitInput(bad)).toBeUndefined();
    }
  });

  it("holds a project's limit to the global cap", () => {
    expect(clampToGlobalCap(3, 4)).toBe(3);
    expect(clampToGlobalCap(8, 4)).toBe(4);
    expect(clampToGlobalCap(2, 1)).toBe(1);
  });
});

describe("per-project and global settings", () => {
  it("defaults to 2, seeds the factory's own project with 3 and gives new projects 2", () => {
    expect(defaultMaxParallelSessionsFor("p-recursive-factory")).toBe(3);
    expect(defaultMaxParallelSessionsFor("p-anything")).toBe(2);
    expect(listAllProjects().every((project) => (project.maxParallelSessions ?? 0) >= 1 || getProjectMaxParallelSessions(project.id) === 2)).toBe(true);
    const created = createProject({ name: "Parallel Test", description: "x", githubOrg: "acme", createdByUserId: "u-admin" });
    expect(getProjectById(created.id)?.maxParallelSessions).toBe(2);
  });

  it("stores a clamped project value and reads the global defaults", () => {
    const projectId = listAllProjects()[0].id;
    setProjectMaxParallelSessions(projectId, 5);
    expect(getProjectMaxParallelSessions(projectId)).toBe(5);
    setProjectMaxParallelSessions(projectId, 0);
    expect(getProjectMaxParallelSessions(projectId)).toBe(1);
    const settings = getSystemSettings();
    expect(settings).toMatchObject({ globalMaxParallelSessions: 4, backgroundJobCap: 2, planLaneSize: 1 });
  });

  it("applies the global cap to a project's limit at dispatch time", () => {
    const projectId = listAllProjects()[0].id;
    setProjectMaxParallelSessions(projectId, 6);
    updateSystemSettings({ ...baseSettings(), globalMaxParallelSessions: 3 });
    expect(effectiveSessionLimit(projectId)).toBe(3);
    updateSystemSettings({ ...baseSettings(), globalMaxParallelSessions: 10 });
    expect(effectiveSessionLimit(projectId)).toBe(6);
  });

  it("is part of the app schema from v8 on", () => {
    expect(Number(CURRENT_DATA_SCHEMA_VERSION)).toBeGreaterThanOrEqual(8);
  });
});

function baseSettings() {
  const current = getSystemSettings();
  return { defaultAiModel: current.defaultAiModel, storagePath: current.sourceCodeRoot, githubAppSettings: current.githubAppSettings };
}

describe("admin settings action", () => {
  const fields = () => {
    const current = getSystemSettings();
    return {
      defaultAiModel: current.defaultAiModel,
      sourceCodeRoot: current.sourceCodeRoot,
      runtimeDataRoot: current.runtimeDataRoot,
      userHomeRoot: current.userHomeRoot,
      schedulerTimezone: current.schedulerTimezone,
      githubAppSettings: current.githubAppSettings
    };
  };

  it("saves valid caps and rejects invalid ones without changing anything", async () => {
    await signInAs("admin");
    await redirectOf(saveSettingsAction(form({ ...fields(), globalMaxParallelSessions: "6", backgroundJobCap: "3", planLaneSize: "2" })));
    expect(getSystemSettings()).toMatchObject({ globalMaxParallelSessions: 6, backgroundJobCap: 3, planLaneSize: 2 });
    for (const bad of ["0", "-2", "1.5", "99", "many"]) {
      await redirectOf(saveSettingsAction(form({ ...fields(), globalMaxParallelSessions: bad })));
    }
    expect(getSystemSettings().globalMaxParallelSessions).toBe(6);
  });

  it("is admin only", async () => {
    await signInAs("power");
    await redirectOf(saveSettingsAction(form({ ...fields(), globalMaxParallelSessions: "9" })));
    expect(getSystemSettings().globalMaxParallelSessions).toBe(4);
  });
});

describe("project parallel sessions action", () => {
  const PROJECT = "p-recursive-core";

  it("lets a power user of the project save, and rejects invalid values", async () => {
    await signInAs("power");
    expect(await redirectOf(saveParallelSessionsAction(form({ projectId: PROJECT, maxParallelSessions: "4" })))).toBe(`/projects/${PROJECT}/autonomy`);
    expect(getProjectMaxParallelSessions(PROJECT)).toBe(4);
    expect(await redirectOf(saveParallelSessionsAction(form({ projectId: PROJECT, maxParallelSessions: "0" })))).toBe(`/projects/${PROJECT}/autonomy`);
    expect(await redirectOf(saveParallelSessionsAction(form({ projectId: PROJECT, maxParallelSessions: "x" })))).toBe(`/projects/${PROJECT}/autonomy`);
    expect(getProjectMaxParallelSessions(PROJECT)).toBe(4);
  });

  it("refuses standard users, signed-out callers and projects the user cannot access", async () => {
    const before = getProjectMaxParallelSessions(PROJECT);
    expect(await redirectOf(saveParallelSessionsAction(form({ projectId: PROJECT, maxParallelSessions: "7" })))).toBe("/login");
    await signInAs("dev");
    expect(await redirectOf(saveParallelSessionsAction(form({ projectId: PROJECT, maxParallelSessions: "7" })))).toBe(`/projects/${PROJECT}/autonomy`);
    expect(await redirectOf(saveParallelSessionsAction(form({ projectId: "p-security-audit", maxParallelSessions: "7" })))).toBe("/projects");
    expect(getProjectMaxParallelSessions(PROJECT)).toBe(before);
    expect(getProjectMaxParallelSessions("p-security-audit")).not.toBe(7);
  });
});

describe("background job lanes", () => {
  beforeEach(() => resetBackgroundJobsForTests());

  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };

  it("reads the cap from the admin setting", async () => {
    updateSystemSettings({ ...baseSettings(), backgroundJobCap: 3 });
    const blocker = gate();
    const started: string[] = [];
    for (const key of ["a", "b", "c", "d"]) {
      enqueueBackgroundJob(key, async () => {
        started.push(key);
        await blocker.promise;
      }, { projectId: "p-x" });
    }
    expect(started).toEqual(["a", "b", "c"]);
    blocker.release();
    await waitForBackgroundJobsForTests();
    expect(started).toEqual(["a", "b", "c", "d"]);
  });

  it("runs plan proposals in their own lane while the general lane is full", async () => {
    const blocker = gate();
    enqueueBackgroundJob("playbook:long-1", () => blocker.promise, { projectId: "p-x" });
    enqueueBackgroundJob("playbook:long-2", () => blocker.promise, { projectId: "p-x" });
    enqueueBackgroundJob("playbook:queued", async () => undefined, { projectId: "p-x" });
    let planned = false;
    const plan = runInPlanLane("plan:b-1", "p-x", async () => {
      planned = true;
      return "plan text";
    });
    await expect(plan).resolves.toBe("plan text");
    expect(planned).toBe(true);
    blocker.release();
    await waitForBackgroundJobsForTests();
  });

  it("limits the plan lane to its own size and runs higher priority first", async () => {
    setBackgroundJobCapsProvider(() => ({ general: 1, plan: 1 }));
    const blocker = gate();
    const order: string[] = [];
    enqueueBackgroundJob("first", () => blocker.promise, { projectId: "p-x" });
    enqueueBackgroundJob("low", async () => void order.push("low"), { projectId: "p-x" });
    enqueueBackgroundJob("high", async () => void order.push("high"), { projectId: "p-x", priority: 5 });
    const planBlocker = gate();
    const planOrder: string[] = [];
    const p1 = runInPlanLane("p1", "p-x", async () => {
      planOrder.push("p1");
      await planBlocker.promise;
    });
    const p2 = runInPlanLane("p2", "p-x", async () => void planOrder.push("p2"));
    expect(planOrder).toEqual(["p1"]);
    planBlocker.release();
    await Promise.all([p1, p2]);
    expect(planOrder).toEqual(["p1", "p2"]);
    blocker.release();
    await waitForBackgroundJobsForTests();
    expect(order).toEqual(["high", "low"]);
  });

  it("keeps the keyed de-duplication and surfaces a plan failure to the caller", async () => {
    const blocker = gate();
    expect(enqueueBackgroundJob("same", () => blocker.promise, { projectId: "p-x" })).toBe(true);
    expect(enqueueBackgroundJob("same", async () => undefined, { projectId: "p-x" })).toBe(false);
    await expect(runInPlanLane("boom", "p-x", async () => Promise.reject(new Error("plan failed")))).rejects.toThrow("plan failed");
    blocker.release();
    await waitForBackgroundJobsForTests();
  });
});

describe("project page panel", () => {
  it("shows running sessions against the limit, what waits and why, and the integration branch", () => {
    const projectId = "p-recursive-core";
    for (const session of listSessionsFor(projectId)) {
      if (session.status === "executing") transitionSessionStatus(session.id, "completed");
    }
    setProjectMaxParallelSessions(projectId, 2);
    const running = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Add caching" });
    setSessionPlan(running.id, "Steps:\n1. Do it");
    transitionSessionStatus(running.id, "executing");
    patchSession(running.id, { areas: ["lib/cache"], branchName: "rf/session-x" });
    const waiting = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Change the cache too" });
    setSessionPlan(waiting.id, "Steps:\n1. Do it");
    patchSession(waiting.id, { autoStart: true, waitReason: "Waiting for the other: both change lib/cache." });
    writeMetadataValue(`dispatch_waiting:${projectId}`, JSON.stringify([{ taskIds: ["it-9"], title: "Fix retries", areas: ["lib/x"], reason: "No free session slot." }]));

    const html = renderToStaticMarkup(<ParallelSessionsPanel projectId={projectId} summary={buildParallelSummary(projectId)} />);
    expect(html).toContain("1 of 2 running");
    expect(html).toContain("rf/session-x");
    expect(html).toContain("both change lib/cache");
    expect(html).toContain("Fix retries");
    expect(html).toContain("No free session slot.");
    expect(html).toContain("rf/integration");
    expect(html).toContain("Nothing merged yet");
  });
});
