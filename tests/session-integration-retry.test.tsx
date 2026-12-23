/** The session page's integration state and waiting reason, and retrying an escalated integration. */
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
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => <span data-auto-refresh="true" /> }));
vi.mock("@/app/components/claude-chat", () => ({ ClaudeChat: () => null }));
vi.mock("@/components/feedback-slot", () => ({ FeedbackSlot: () => null, isRecent: () => false }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import { retryIntegrationAction } from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/actions";
import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { createSession, getSessionById, patchSession, setProjectMaxParallelSessions, setSessionPlan, transitionSessionStatus, updateSessionReflectionStatus } from "@/lib/mock-db";
import type { IntegrationState } from "@/lib/types";
import { PROJECT, clearBusyProject } from "./autonomy-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

function session(state?: Partial<IntegrationState>, projectId = PROJECT) {
  const created = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Work" });
  setSessionPlan(created.id, "Steps:\n1. Do it");
  patchSession(created.id, { branchName: `rf/session-${created.id}` });
  if (state) {
    transitionSessionStatus(created.id, "completed");
    // Otherwise the pending reflection refreshes the page by itself.
    updateSessionReflectionStatus(created.id, "skipped");
    const now = new Date().toISOString();
    patchSession(created.id, { integrationState: { status: "escalated", attempts: 4, queuedAt: now, updatedAt: now, message: "Conflicting files: <b>a.txt</b>", ...state } });
  }
  return created.id;
}

const page = async (sessionId: string) =>
  renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId: PROJECT, sessionId }), searchParams: Promise.resolve({}) }));

async function retry(sessionId: string, projectId = PROJECT) {
  const data = new FormData();
  data.set("projectId", projectId);
  data.set("sessionId", sessionId);
  const error = await retryIntegrationAction(data).then(
    () => undefined,
    (caught: unknown) => caught
  );
  return controlFlowOutcome(error);
}

const state = (sessionId: string) => getSessionById(sessionId)?.integrationState;

beforeEach(() => {
  cookieStore.clear();
  clearBusyProject();
  setProjectMaxParallelSessions(PROJECT, 2);
});

describe("the session page", () => {
  it("shows why an approved session is waiting", async () => {
    const id = session();
    patchSession(id, { waitReason: "changes lib/x, like s-9 which is in progress" });
    await signInAs("dev");
    const markup = await page(id);
    expect(markup).toContain("Waiting to start");
    expect(markup).toContain("changes lib/x, like s-9 which is in progress");
    expect(markup).not.toContain("Retry integration");
  });

  it("shows the integration state and escaped message, with a retry button after an escalation", async () => {
    const id = session({});
    await signInAs("dev");
    const markup = await page(id);
    expect(markup).toContain("Integration: Needs a person");
    expect(markup).toContain("Sent back to the agent 4 times.");
    expect(markup).toContain("Conflicting files: &lt;b&gt;a.txt&lt;/b&gt;");
    expect(markup).toContain("Retry integration");
    expect(markup).not.toContain('data-auto-refresh="true"');
  });

  it.each(["queued", "merging"] as const)("refreshes while %s and offers no retry", async (status) => {
    const id = session({ status });
    await signInAs("dev");
    const markup = await page(id);
    expect(markup).toContain('data-auto-refresh="true"');
    expect(markup).not.toContain("Retry integration");
  });

  it("offers no retry when the action would refuse it", async () => {
    const id = session({});
    setProjectMaxParallelSessions(PROJECT, 1);
    await signInAs("dev");
    expect(await page(id)).not.toContain("Retry integration");
  });
});

describe("dependency installs on the pages", () => {
  const record = (outcome: "installed" | "failed", at = new Date().toISOString()) => ({ outcome, durationMs: 65_000, at });
  const projectPage = async () => renderToStaticMarkup(await ProjectOverviewPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({}) }));
  const panel = (markup: string) => markup.slice(markup.indexOf('id="parallel-sessions"'), markup.indexOf("</article>", markup.indexOf('id="parallel-sessions"')));

  it("shows the outcome and duration on the session page", async () => {
    const id = session();
    patchSession(id, { dependencyInstall: record("failed") });
    await signInAs("dev");
    expect((await page(id)).replaceAll("<!-- -->", "")).toContain("Dependency install (npm ci) failed after 1 min 5 s. Ask the agent in this session to run npm ci and fix what it reports.");
  });

  it("lists the newest failed installs of unfinished sessions with the total", async () => {
    const ids = Array.from({ length: 7 }, (_, index) => {
      const id = session();
      patchSession(id, { dependencyInstall: record("failed", `2026-01-0${index + 1}T00:00:00.000Z`) });
      return id;
    });
    const succeeded = session();
    patchSession(succeeded, { dependencyInstall: record("installed") });
    const done = session();
    patchSession(done, { dependencyInstall: record("failed", "2027-01-01T00:00:00.000Z") });
    transitionSessionStatus(done, "completed");
    await signInAs("dev");

    const markup = panel((await projectPage()).replaceAll("<!-- -->", ""));
    expect(markup).toContain("Failed dependency installs (7)");
    expect(markup).toContain("Showing the newest 5.");
    expect(markup).toContain("Open a session and ask its agent to run npm ci");
    const listed = [...markup.matchAll(/sessions\/([^"]+)"/g)].map((match) => match[1]);
    expect(listed).toEqual(ids.slice(2).reverse());
  });
});

describe("the project page's integration list", () => {
  it("uses the plain status labels", async () => {
    const id = session({ status: "checks_failed" });
    await signInAs("dev");
    const markup = renderToStaticMarkup(await ProjectOverviewPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({}) }));
    expect(markup.replaceAll("<!-- -->", "")).toContain(`${id}: Checks failed, sent back to the agent`);
  });
});

describe("retrying an integration", () => {
  it("queues the session again with a fresh count for a project member, once", async () => {
    const id = session({});
    await signInAs("dev");
    expect((await retry(id))?.redirectTo).toBe(`/projects/${PROJECT}/sessions/${id}`);
    expect(state(id)).toMatchObject({ status: "queued", attempts: 0, retried: true });
    const first = state(id);
    await retry(id);
    expect(state(id)).toEqual(first);
  });

  it("refuses a signed-out user", async () => {
    const id = session({});
    const before = state(id);
    expect((await retry(id))?.redirectTo).toContain("/login");
    expect(state(id)).toEqual(before);
  });

  it("refuses a non-member", async () => {
    const id = session({}, "p-security-audit");
    const before = state(id);
    await signInAs("dev");
    expect((await retry(id, "p-security-audit"))?.redirectTo).toBe("/projects");
    expect(state(id)).toEqual(before);
  });

  it("refuses a session of another project", async () => {
    setProjectMaxParallelSessions("p-security-audit", 2);
    const id = session({}, "p-security-audit");
    const before = state(id);
    await signInAs("dev");
    expect((await retry(id))?.status).toBe(404);
    expect(state(id)).toEqual(before);
  });

  it.each(["queued", "merging", "merged", "conflict", "checks_failed"] as const)("refuses an integration that is %s", async (status) => {
    const id = session({ status });
    const before = state(id);
    await signInAs("dev");
    await retry(id);
    expect(state(id)).toEqual(before);
  });

  it("refuses a session that is not completed", async () => {
    const id = session({});
    transitionSessionStatus(id, "executing");
    const before = state(id);
    await signInAs("dev");
    await retry(id);
    expect(state(id)).toEqual(before);
  });

  it("keeps the old count when integration is off", async () => {
    const id = session({});
    setProjectMaxParallelSessions(PROJECT, 1);
    const before = state(id);
    await signInAs("dev");
    await retry(id);
    expect(state(id)).toEqual(before);
  });
});
