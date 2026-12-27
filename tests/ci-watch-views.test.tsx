/** Who sees what the CI watch produced: excerpts and run links only for members of the project. */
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
import ProjectPage from "@/app/(workspace)/projects/[projectId]/page";
import { ParallelSessionsPanel } from "@/components/parallel-sessions-panel";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { writeCiBranch } from "@/lib/ci-watch/state";
import { pipelineScope } from "@/lib/list-scope";
import { CI_WATCH_SOURCE, countImprovementTasks, createImprovementTaskFromPlaybook, createProject, getImprovementTask, listUsers } from "@/lib/mock-db";
import { buildParallelSummary } from "@/lib/parallel/summary";
import { collectImprovementQueue } from "@/lib/playbooks/collectors/improvement-queue";
import { markUntrusted } from "@/lib/untrusted-text";

const SHA = "d".repeat(40);
const RUN_URL = "https://github.com/acme/secret/actions/runs/77";
let secret: string;

function ciTask(projectId: string, mark: string) {
  return createImprovementTaskFromPlaybook({
    projectId,
    sourceSessionId: CI_WATCH_SOURCE,
    title: `Fix failing CI on main (${mark})`,
    detail: `CI note: ${mark}-note ${SHA} ${RUN_URL}`,
    recommendation: `Run: ${RUN_URL}\nCommit: ${SHA}\n${markUntrusted(`${mark}-excerpt`)}`,
    priority: 95,
    triageKept: true
  })!;
}

beforeEach(() => {
  cookieStore.clear();
  secret = createProject({ name: "Secret", description: "s", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
});

async function signIn(account: "admin" | "power") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}
const user = (username: string) => listUsers().find((entry) => entry.username === username)!;
const none = () => Promise.resolve({});
const page = async (searchParams: Record<string, string>) => renderToStaticMarkup(await PipelinePage({ searchParams: Promise.resolve(searchParams) }));

async function redirectOf(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  expect(controlFlowOutcome(error)?.redirectTo, `expected a redirect, got ${String(error)}`).toBeDefined();
  return (error as { digest: string }).digest.split(";")[2];
}

describe("CI watch tasks in the improvement pipeline", () => {
  it.each(["admin", "power"] as const)("hides excerpts, run and commit from a %s who is not a member", async (account) => {
    const task = ciTask(secret, "hush");
    await signIn(account);
    const html = await page({ taskId: task.id });
    expect(html).toContain("Fix failing CI on main (hush)");
    expect(html).toContain("Hidden:");
    for (const hidden of ["hush-excerpt", "hush-note", SHA, RUN_URL]) expect(html).not.toContain(hidden);

    const scope = pipelineScope(user(account));
    for (const q of ["hush-excerpt", "hush-note", SHA, "actions/runs/77"]) expect(countImprovementTasks(scope, { q })).toBe(0);
    for (const q of ["failing CI on main (hush)", task.id]) expect(countImprovementTasks(scope, { q })).toBe(1);

    const form = new FormData();
    form.set("taskId", task.id);
    form.set("status", "rejected");
    expect(await redirectOf(updateTaskStatusAction(form))).toBe("/projects?error=project_access_denied");
    expect(getImprovementTask(task.id)?.status).toBe("queued");
  });

  it("shows them to a member of the project", async () => {
    const task = ciTask("p-recursive-core", "open");
    await signIn("admin");
    const html = await page({ taskId: task.id });
    for (const shown of ["open-excerpt", "open-note", SHA, RUN_URL]) expect(html).toContain(shown);
  });

  it("still searches the text of other tasks", async () => {
    createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", runId: "pr-1", title: "Plain", detail: "why-word", recommendation: "what-word" });
    for (const q of ["why-word", "what-word"]) expect(countImprovementTasks(pipelineScope(user("admin")), { q })).toBe(1);
  });

  it("leaves the excerpts out of what the queue collector quotes", () => {
    ciTask("p-recursive-core", "quoted");
    const output = collectImprovementQueue({ project: { id: "p-recursive-core" }, now: new Date() } as Parameters<typeof collectImprovementQueue>[0]);
    expect(output).toContain("Fix failing CI on main (quoted)");
    expect(output).not.toContain("quoted-excerpt");
  });
});

describe("CI results on the project page", () => {
  const panel = () => renderToStaticMarkup(<ParallelSessionsPanel projectId="p-recursive-core" summary={buildParallelSummary("p-recursive-core")} />);

  it("shows each branch's result beside the integration state, before anything is merged", () => {
    expect(panel()).not.toContain("GitHub CI");
    writeCiBranch("p-recursive-core", "rf/integration", { conclusion: "failure", sha: SHA, runId: 77, at: "2026-12-22T18:25:00Z", reported: [] });
    writeCiBranch("p-recursive-core", "main", { conclusion: "success", sha: SHA, runId: 78, at: "2026-12-22T18:00:00Z", reported: [] });
    const html = panel();
    expect(html).toContain("Nothing merged yet");
    for (const shown of ["GitHub CI", "rf/integration", "Failing", "Passing", "ddddddd", "2026-12-22 18:25", "/actions/runs/77", "https://github.com/"]) {
      expect(html).toContain(shown);
    }
    expect(html).not.toContain(SHA);
  });

  it("shows that CI did not run next to the red state, with the reason and that run", () => {
    writeCiBranch("p-recursive-core", "main", {
      conclusion: "failure", sha: SHA, runId: 77, at: "2026-12-22T18:25:00Z", reported: [],
      notRun: { sha: SHA, runId: 79, attempt: 1, at: "2026-12-23T14:32:00Z", reason: "The job was not started <b>" }
    });
    const html = panel();
    for (const shown of ["Failing", "text-danger", "CI did not run", "text-warning", "The job was not started &lt;b&gt;", "/actions/runs/79", "/actions/runs/77"]) {
      expect(html).toContain(shown);
    }
    expect(html).toContain("started by hand");
  });

  it("refuses the page to someone outside the project", async () => {
    writeCiBranch(secret, "main", { conclusion: "failure", sha: SHA, runId: 77, at: "2026-12-22T18:25:00Z", reported: [] });
    await signIn("admin");
    expect(await redirectOf(ProjectPage({ params: Promise.resolve({ projectId: secret }), searchParams: none() }))).toBe("/projects?error=project_access_denied");
  });
});
