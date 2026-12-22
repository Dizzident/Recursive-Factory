import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
const runNow = vi.fn();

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
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/dispatch/controller", () => ({ getDispatchController: () => ({ runNow }) }));

import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import { checkQueueNowAction } from "@/app/(workspace)/projects/[projectId]/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { writeDispatcherStatus } from "@/lib/dispatch/status";
import { createImprovementTaskFromPlaybook, hasProjectAccess } from "@/lib/mock-db";
import { PROJECT, clearQueuedTasks } from "./autonomy-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

async function press(projectId = PROJECT) {
  const data = new FormData();
  data.append("projectId", projectId);
  const error = await checkQueueNowAction(data).then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  return controlFlowOutcome(error)?.redirectTo;
}

const page = async () => renderToStaticMarkup(await ProjectOverviewPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({}) }));

beforeEach(() => {
  runNow.mockClear();
});

describe("check the queue now", () => {
  it("runs a pass for an administrator", async () => {
    await signInAs("admin");
    expect(await press()).toBe(`/projects/${PROJECT}`);
    expect(runNow).toHaveBeenCalledWith(PROJECT);
  });

  it("runs a pass for a power user of the project", async () => {
    await signInAs("power");
    expect(hasProjectAccess("u-power", PROJECT)).toBe(true);
    await press();
    expect(runNow).toHaveBeenCalledWith(PROJECT);
  });

  it("refuses a standard member with the forbidden message and starts no pass", async () => {
    await signInAs("dev");
    expect(hasProjectAccess("u-standard", PROJECT)).toBe(true);
    const data = new FormData();
    data.append("projectId", PROJECT);
    const error = await checkQueueNowAction(data).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect((error as { digest: string }).digest).toContain(`/projects/${PROJECT}?error=check_queue_forbidden`);
    expect(runNow).not.toHaveBeenCalled();
  });

  it("refuses someone who is not signed in", async () => {
    cookieStore.clear();
    expect(await press()).toContain("/login");
    expect(runNow).not.toHaveBeenCalled();
  });
});

describe("the work queue on the project page", () => {
  it("shows the queue depth, the next check and why it waits, with the button for those allowed", async () => {
    clearQueuedTasks();
    createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "r", title: "Tidy lib/a.ts", detail: "d", recommendation: "r" });
    writeDispatcherStatus(PROJECT, { lastCheckAt: "2026-12-21T10:00:00.000Z", nextCheckAt: "2026-12-21T10:06:00.000Z", intervalMs: 360_000, code: "area_conflict", queueDepth: 1 });
    await signInAs("admin");
    const html = await page();
    expect(html).toContain("Work queue");
    expect(html).toContain("2026-12-21 10:06 UTC");
    expect(html).toContain("Queued work changes the same code as work in progress.");
    // Once in the status block and once in the activity panel.
    expect(html.match(/Check the queue now/g)).toHaveLength(2);
  });

  it("hides the button from others and says when nothing was checked yet", async () => {
    await signInAs("dev");
    const html = await page();
    expect(html).toContain("Not checked yet.");
    expect(html).not.toContain("Check the queue now");
  });
});
