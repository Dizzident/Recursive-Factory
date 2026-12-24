/** Which tasks the pipeline lets a person Approve, Reject or Requeue, on the page and on the server. */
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
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/startup", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/startup")>()), ensureApplicationRuntimeStarted: vi.fn() }));

import { updateTaskStatusAction } from "@/app/(workspace)/improvement-pipeline/actions";
import PipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { allowedTaskActions } from "@/lib/improvement-actions";
import { createImprovementTaskFromPlaybook, createProject, createSession, getImprovementTask, listUsers, patchImprovementTask } from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";

const user = (username: string) => listUsers().find((entry) => entry.username === username)!;
let projectId: string;
let sessionId: string;
let count = 0;

beforeEach(async () => {
  cookieStore.clear();
  expect(await loginWithInternalOAuth("power", "power")).toBeTruthy();
  projectId = createProject({ name: "Pipe", description: "p", githubOrg: "acme", createdByUserId: user("power").id }).id;
  sessionId = createSession({ projectId, userId: user("power").id, agentId: "a-fullstack", initialPrompt: "work" }).id;
});

type Patch = Parameters<typeof patchImprovementTask>[1];
function task(patch: Patch = {}, project = projectId): ImprovementTask {
  count += 1;
  const made = createImprovementTaskFromPlaybook({ projectId: project, title: `Task ${count}`, detail: "d", recommendation: "r", triageKept: true })!;
  return patchImprovementTask(made.id, patch)!;
}

async function post(taskId: string, status: string): Promise<string> {
  const form = new FormData();
  form.set("taskId", taskId);
  form.set("status", status);
  const error = await updateTaskStatusAction(form).then(
    () => undefined,
    (caught: unknown) => caught
  );
  return (error as { digest: string }).digest.split(";")[2];
}
const page = async (taskId: string, extra: Record<string, string> = {}) => renderToStaticMarkup(await PipelinePage({ searchParams: Promise.resolve({ taskId, ...extra }) }));

const REFUSAL = "This task can no longer be changed that way. Reload the page to see its current state.";

const CLOSED: Array<[string, () => ImprovementTask, string]> = [
  ["deployed", () => task({ status: "deployed" }), "This task is already deployed."],
  ["rejected", () => task({ status: "rejected" }), "This task was rejected."],
  ["being planned", () => task({ dispatchState: "planning" }), "A plan is being written for this task."],
  ["approved in a session", () => task({ status: "approved", dispatchSessionId: sessionId }), "This task is being worked on in a session. It is decided there."],
  ["testing in a session", () => task({ status: "testing", dispatchSessionId: sessionId }), "This task is being worked on in a session. It is decided there."],
  ["unreadable", () => task({ status: "broken" as ImprovementTask["status"] }), "This task&#x27;s state cannot be read, so it cannot be changed here."]
];

const OPEN: Array<[string, () => ImprovementTask]> = [
  ["queued", () => task()],
  ["queued and blocked", () => task({ dispatchState: "blocked", dispatchSessionId: sessionId })],
  ["approved with no session", () => task({ status: "approved" })],
  ["testing with no session", () => task({ status: "testing" })],
  ["testing whose session record is gone", () => task({ status: "testing", dispatchSessionId: "s-gone" })]
];

describe("pipeline actions by task state", () => {
  it.each(CLOSED)("refuses Approve and Reject for a task that is %s, and shows why instead of the buttons", async (_name, make, sentence) => {
    const stored = make();
    for (const status of ["deployed", "rejected"]) {
      expect(await post(stored.id, status)).toBe(`/improvement-pipeline?taskId=${stored.id}&error=task_state_refused`);
    }
    expect(getImprovementTask(stored.id)).toEqual(stored);
    const html = await page(stored.id, { error: "task_state_refused" });
    expect(html).toContain(sentence);
    expect(html).toContain(REFUSAL);
    expect(html).not.toContain("Approve Manual Deployment");
    expect(html).not.toContain(">Reject<");
    expect(html).not.toContain(">Requeue<");
  });

  it.each(OPEN)("allows Approve and Reject for a task that is %s", async (_name, make) => {
    for (const status of ["deployed", "rejected"]) {
      const stored = make();
      const html = await page(stored.id);
      expect(html).toContain("Approve Manual Deployment");
      expect(html).toContain(">Reject<");
      expect(await post(stored.id, status)).toContain("toast=task_updated");
      expect(getImprovementTask(stored.id)?.status).toBe(status);
    }
  });

  it.each(["testing", "approved"])("refuses to set %s from the pipeline, whatever the state", async (status) => {
    for (const stored of [task(), task({ status: "rejected", mergedIntoTaskId: "it-1" })]) {
      expect(await post(stored.id, status)).toContain("error=task_state_refused");
      expect(getImprovementTask(stored.id)).toEqual(stored);
    }
  });

  it.each([{}, { status: "deployed" }, { status: "rejected" }] as Patch[])("refuses Requeue for %o without a merge or close link", async (patch) => {
    const stored = task(patch);
    expect(await post(stored.id, "queued")).toContain("error=task_state_refused");
    expect(getImprovementTask(stored.id)).toEqual(stored);
  });

  it.each([{ mergedIntoTaskId: "it-1" }, { closedAsFixedByTaskId: "it-1" }] as Patch[])("requeues a rejected task with %o", async (link) => {
    const other = task();
    const patch = Object.fromEntries(Object.keys(link).map((key) => [key, other.id])) as Patch;
    const stored = task({ status: "rejected", ...patch });
    const html = await page(stored.id);
    expect(html).toContain(">Requeue<");
    expect(html).not.toContain("Approve Manual Deployment");
    expect(await post(stored.id, "queued")).toContain("toast=task_updated");
    expect(getImprovementTask(stored.id)?.status).toBe("queued");
  });

  it("links the session for a member of its project only", async () => {
    const stored = task({ status: "testing", dispatchSessionId: sessionId });
    const link = `<a href="/projects/${projectId}/sessions/${sessionId}" class="text-accent">This task is being worked on`;
    expect(await page(stored.id)).toContain(link);

    cookieStore.clear();
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    const html = await page(stored.id);
    expect(html).toContain("This task is being worked on in a session. It is decided there.");
    expect(html).not.toContain(link);
  });

  it("keeps the role and membership refusals in front of the state check", async () => {
    const stored = task({ status: "deployed" });
    cookieStore.clear();
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    expect(await post(stored.id, "rejected")).toBe("/projects?error=project_access_denied");
    cookieStore.clear();
    expect(await loginWithInternalOAuth("dev", "dev")).toBeTruthy();
    expect(await post(stored.id, "rejected")).toBe("/dashboard?error=access_denied");
    expect(getImprovementTask(stored.id)).toEqual(stored);
  });

  it("offers nothing for an auto-verified or a playbook update task", () => {
    const base = task();
    expect(allowedTaskActions({ ...base, autoVerified: true }, false)).toEqual({ decide: false, requeue: false });
    expect(allowedTaskActions({ ...base, type: "playbook_update" }, false)).toEqual({ decide: false, requeue: false });
  });
});
