/** Session status wording: every status has a label, and every screen that shows a session status uses it. */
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

// AutoRefresh needs a mounted app router.
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

// Without a live Claude process the dashboard shows "Stalled"; each test chooses which it wants.
const live = vi.hoisted(() => ({ value: true }));
vi.mock("@/lib/claude/runtime-session-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/claude/runtime-session-service")>()),
  hasLiveRuntimeForAppSession: () => live.value
}));

import DashboardPage from "@/app/(workspace)/dashboard/page";
import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import NewSessionPage from "@/app/(workspace)/projects/[projectId]/sessions/new/page";
import ProjectSessionsPage from "@/app/(workspace)/projects/[projectId]/sessions/page";
import { SessionStatusBadge } from "@/components/status-badge";
import { loginWithInternalOAuth } from "@/lib/auth";
import { createSession, listRecentRunningSessionViews, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { SESSION_STATUS_LABELS, sessionStatusLabel } from "@/lib/session-status";
import type { Session } from "@/lib/types";

// A new Session status fails typecheck here until it is listed, and then needs a label.
const EVERY_STATUS: Record<Session["status"], true> = {
  pending_input: true,
  refining: true,
  approved: true,
  executing: true,
  completed: true,
  failed: true
};
const statuses = Object.keys(EVERY_STATUS) as Session["status"][];

const projectId = "p-recursive-core";
const params = Promise.resolve({ projectId });
const noQuery = Promise.resolve({});

// React separates adjacent text nodes with empty comments.
const text = (html: string) => html.replaceAll("<!-- -->", "");

function newSession(): Session {
  return createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Label check" });
}

function approvedSession(): Session {
  return setSessionPlan(newSession().id, "Steps:\n1. Do it")!;
}

describe("session status labels", () => {
  it("has a non-empty label for every status and no extra keys", () => {
    expect(Object.keys(SESSION_STATUS_LABELS).sort()).toEqual([...statuses].sort());
    for (const status of statuses) {
      expect(sessionStatusLabel(status).trim()).not.toBe("");
    }
  });

  it("words approved as awaiting approval", () => {
    expect(sessionStatusLabel("approved")).toBe("Awaiting approval");
  });
});

describe("displays use the shared labels", () => {
  beforeEach(async () => {
    cookieStore.clear();
    live.value = true;
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
  });

  it.each(statuses)("badge: %s", (status) => {
    expect(renderToStaticMarkup(<SessionStatusBadge status={status} />)).toContain(`>${SESSION_STATUS_LABELS[status]}</span>`);
  });

  it("sessions page filter options keep their values and order", async () => {
    const html = renderToStaticMarkup(await ProjectSessionsPage({ params, searchParams: noQuery }));
    const select = html.match(/<select name="status"[^>]*>(.*?)<\/select>/)![1];
    const options = [...select.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);
    expect(options).toEqual([
      ["all", "All"],
      ...(["executing", "completed", "failed", "refining", "approved"] as const).map((status) => [status, SESSION_STATUS_LABELS[status]]),
      ["closed", "Closed"]
    ]);
  });

  it("dashboard active sessions", async () => {
    transitionSessionStatus(approvedSession().id, "executing");
    const html = renderToStaticMarkup(await DashboardPage({ searchParams: noQuery }));
    expect(html).toContain(`>${SESSION_STATUS_LABELS.executing}</span>`);
    expect(html).not.toContain(">executing</span>");
  });

  it("dashboard shows a pending-input session with its shared label, not Stalled", async () => {
    live.value = false;
    // Only the seed data has a pending-input session: nothing moves a session into that status.
    const sessionId = "s-1202";
    expect(listRecentRunningSessionViews("u-admin").find((view) => view.sessionId === sessionId)?.status).toBe("pending_input");

    const html = text(renderToStaticMarkup(await DashboardPage({ searchParams: noQuery })));
    const row = html.split("<li").find((item) => item.includes(`${sessionId}</p>`))!;
    expect(row).toContain(`>${SESSION_STATUS_LABELS.pending_input}</span>`);
    expect(row).not.toContain(">Stalled</span>");
  });

  it("dashboard keeps the separate Stalled state", async () => {
    live.value = false;
    transitionSessionStatus(approvedSession().id, "executing");
    const html = renderToStaticMarkup(await DashboardPage({ searchParams: noQuery }));
    expect(html).toContain(">Stalled</span>");
  });

  it("project page recent sessions", async () => {
    const session = approvedSession();
    const html = text(renderToStaticMarkup(await ProjectOverviewPage({ params, searchParams: noQuery })));
    expect(html).toContain(`${session.id}</a> • ${SESSION_STATUS_LABELS.approved} • `);
  });

  it("new-session page linked sessions", async () => {
    const session = approvedSession();
    const html = text(renderToStaticMarkup(await NewSessionPage({ params, searchParams: noQuery })));
    expect(html).toContain(`<span>${session.id}</span><span class="text-xs text-muted">(${SESSION_STATUS_LABELS.approved})</span>`);
  });
});
